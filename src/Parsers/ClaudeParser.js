import '../../types.js'
import { createConversationItem } from '../ConversationProcessor.js'
import { t } from '../I18n.js'
import { apiGet, marker as _marker, fence as _fence } from '../RemoteUtils.js'
import { toIso, latestIso, modelId, unique } from '../Metadata.js'

const CONVERSATION_PATH = /\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const CONVERSATION_REQUEST = /^\/api\/organizations\/([0-9a-f-]{36})\/chat_conversations\/([0-9a-f-]{36})(?:\/|$)/i

/**
 * Reads the active organization UUID from the claude.ai cookies, if present.
 * @returns {string|null} The organization UUID or null.
 */
function _orgFromCookie() {
	const match = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([0-9a-f-]{36})/i)
	return match ? match[1] : null
}

/**
 * Fetches one conversation.
 * @param {string} orgId - The organization UUID.
 * @param {string} conversationId - The conversation UUID.
 * @param {AbortSignal} [signal] - Cancellation signal.
 * @returns {Promise<object|null>} The conversation, or null when it has no messages.
 * @throws {Error} when the request fails; the message omits the path and its UUIDs.
 */
async function _fetchConversation(orgId, conversationId, signal) {
	try {
		const data = await apiGet(
			`/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=True&rendering_mode=messages&render_all_tools=true`,
			undefined,
			{ signal },
		)
		return data && Array.isArray(data.chat_messages) && data.chat_messages.length ? data : null
	} catch (e) {
		throw new Error(String(e.message).replace(/ \/\S+/, ''))
	}
}

/**
 * Fetches the conversation named in the page URL, trying each organization.
 * @param {string} conversationId - The conversation UUID.
 * @param {AbortSignal} [signal] - Cancellation signal.
 * @returns {Promise<object|null>} The conversation, or null when it has no messages.
 * @throws {Error} the last request error when every organization failed.
 */
async function _fetchByPath(conversationId, signal) {
	const orgIds = []
	const cookieOrg = _orgFromCookie()
	if (cookieOrg) {
		orgIds.push(cookieOrg)
	}
	try {
		const orgs = await apiGet('/api/organizations', undefined, { signal })
		for (const org of Array.isArray(orgs) ? orgs : []) {
			if (org.uuid && !orgIds.includes(org.uuid)) {
				orgIds.push(org.uuid)
			}
		}
	} catch (e) {
		// cookie-derived org may still work
	}

	let lastError = null
	for (const orgId of orgIds) {
		try {
			return await _fetchConversation(orgId, conversationId, signal)
		} catch (e) {
			if (signal && signal.aborted) throw e
			// wrong org for this conversation: try the next one
			lastError = e
		}
	}
	if (lastError) throw lastError
	return null
}

/** Reduces text to its letters and digits, so Markdown source and rendered text compare equal. */
const _letters = (text) => text.replace(/[^\p{L}\p{N}]/gu, '')

/**
 * True when every prompt paragraph visible on the page occurs in the
 * conversation's human messages. Paragraphs are compared because code blocks
 * have language labels on the page that the message text lacks.
 * @param {object} data - The conversation from the API.
 * @returns {boolean}
 */
function _matchesPage(data) {
	const prompts = data.chat_messages.filter((m) => m.sender === 'human').map((m) => _letters(_humanMarkdown(m).markdown))
	const visible = [...document.querySelectorAll('[data-testid="user-message"] p')].map((p) => _letters(p.textContent)).filter(Boolean)
	return visible.length > 0 && visible.every((text) => prompts.some((prompt) => prompt.includes(text)))
}

/**
 * Fetches the conversation of a page whose URL has no UUID, i.e., an incognito
 * chat (/new?incognito). The UUIDs come from the requests the page has made,
 * newest first. Those may belong to a chat opened earlier in the same tab, so
 * a conversation is accepted only if it contains the visible prompts.
 * @param {AbortSignal} [signal] - Cancellation signal.
 * @returns {Promise<object|null>} The conversation.
 * @throws {Error} when no request matches the page.
 */
async function _fetchByRequests(signal) {
	const seen = new Map()
	for (const entry of performance.getEntriesByType('resource').reverse()) {
		const url = new URL(entry.name, window.location.href)
		const match = url.origin === window.location.origin && url.pathname.match(CONVERSATION_REQUEST)
		if (match && !seen.has(match[2])) seen.set(match[2], match[1])
	}
	let reason = 'no conversation ID in the page URL or its requests'
	for (const conversationId of seen.keys()) {
		try {
			const data = await _fetchConversation(seen.get(conversationId), conversationId, signal)
			if (data && _matchesPage(data)) return data
			reason = 'the conversations found do not match the page'
		} catch (e) {
			if (signal && signal.aborted) throw e
			reason = e.message
		}
	}
	throw new Error(reason)
}

/**
 * Maps an assistant message's content blocks to Markdown, preserving artifact
 * sources and marking tool invocations. Thinking blocks are intentionally
 * excluded (model chrome, not conversation content).
 * @param {object} message - A chat_messages entry from the conversation API.
 * @returns {string} The Markdown source of the response.
 */
function _assistantMarkdown(message) {
	const blocks = Array.isArray(message.content) ? message.content : []
	const parts = []
	for (const block of blocks) {
		if (block.type === 'text' && block.text) {
			parts.push(block.text.trim())
		} else if (block.type === 'tool_use') {
			const input = block.input || {}
			if (block.name === 'artifacts' && input.command !== 'delete') {
				const title = input.title || input.id || 'artifact'
				parts.push(`> ${_marker(t('artifact'), title)}`)
				if (typeof input.content === 'string' && input.content.trim()) {
					parts.push(_fence(input.content, input.language || ''))
				}
			} else if (block.name !== 'artifacts') {
				const detail = typeof input.query === 'string' ? `${block.name} — ${input.query}` : block.name
				parts.push(`> ${_marker(t('tool'), detail)}`)
			}
		}
		// 'thinking' and 'tool_result' blocks are skipped on purpose
	}
	const markdown = parts.join('\n\n')
	return markdown || (message.text || '').trim()
}

/**
 * Reads the metadata the API records for a message. Completion is the latest
 * content-block stop_timestamp (assistant messages only); the model is the
 * message's own identifier, never the conversation-level one.
 * @param {object} message - A chat_messages entry from the conversation API.
 * @returns {{created: string|null, completed: string|null, updated: string|null, models: string[]}}
 */
function _meta(message) {
	const blocks = Array.isArray(message.content) ? message.content : []
	return {
		created: toIso(message.created_at),
		completed: message.sender === 'assistant' ? latestIso(blocks.map((b) => toIso(b && b.stop_timestamp))) : null,
		updated: toIso(message.updated_at),
		models: unique([modelId(message.model)]),
	}
}

/**
 * Maps a human message to Markdown text plus its attachment list. Text
 * attachments carry their extracted content (otherwise lost from the DOM).
 * @param {object} message - A chat_messages entry from the conversation API.
 * @returns {{markdown: string, attachments: string[]}}
 */
function _humanMarkdown(message) {
	const blocks = Array.isArray(message.content) ? message.content : []
	const texts = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text.trim())
	const parts = [texts.length ? texts.join('\n\n') : (message.text || '').trim()]
	const attachments = []
	for (const att of message.attachments || []) {
		if (!att.file_name) continue
		attachments.push(att.file_name)
		if (typeof att.extracted_content === 'string' && att.extracted_content.trim()) {
			parts.push(`> ${_marker(t('attachment'), att.file_name)}`)
			parts.push(_fence(att.extracted_content))
		}
	}
	for (const file of [...(message.files || []), ...(message.files_v2 || [])]) {
		if (file.file_name && !attachments.includes(file.file_name)) {
			attachments.push(file.file_name)
		}
	}
	return { markdown: parts.filter(Boolean).join('\n\n'), attachments }
}

/**
 * Collects attachment file names surrounding a DOM user-message node.
 * Thumbnails are siblings of the message bubble inside the turn container:
 * document cards expose the name in an inner <h3>, image previews in a
 * data-testid attribute shaped like a file name.
 * @param {Element} node - The [data-testid="user-message"] element.
 * @returns {string[]} The attachment file names.
 */
function _domAttachments(node) {
	let container = node
	for (let i = 0; i < 8 && container.parentElement; i++) {
		container = container.parentElement
		if (container.querySelector('[data-testid="file-thumbnail"], [class*="group/thumbnail"]')) {
			break
		}
	}
	const names = []
	container.querySelectorAll('[data-testid="file-thumbnail"] h3').forEach((h3) => {
		const name = h3.textContent.trim()
		if (name && !names.includes(name)) names.push(name)
	})
	container.querySelectorAll('[data-testid]').forEach((el) => {
		const tid = el.getAttribute('data-testid')
		if (/\.[a-z0-9]{2,5}$/i.test(tid) && !names.includes(tid)) {
			names.push(tid)
		}
	})
	return names
}

/**
 * Replaces each code block widget (copy button, language label, scroller) by
 * its bare <pre>; the language stays in the class of the inner <code>.
 * @param {Element} node - The message element, modified in place.
 */
function _unwrapCode(node) {
	node.querySelectorAll('[data-not-prose] pre').forEach((pre) => pre.closest('[data-not-prose]').replaceWith(pre))
}

/**
 * Builds the content container for a DOM response node: keeps the
 * .standard-markdown blocks and interleaves one-line markers for artifact
 * cards and tool-status chips, in document order. Falls back to the whole
 * node when no markdown blocks are present (older DOM).
 * @param {Element} node - The response element.
 * @returns {Element} A detached container with the response content.
 */
function _domResponseContent(node) {
	const doc = node.ownerDocument
	const pieces = node.querySelectorAll('.standard-markdown, [class*="artifact-block-cell"], button[class*="group/status"], [data-testid="TurnStatus"]')
	if (!pieces.length) {
		return node
	}
	const container = doc.createElement('div')
	const taken = []
	let lastMarker = ''
	const addMarker = (text) => {
		// Hover-preview duplicates the artifact card in the DOM: skip repeats
		if (!text || text === lastMarker) return
		lastMarker = text
		const p = doc.createElement('p')
		// Rendered as a raw "> [...]" blockquote by the Turndown rule in
		// OutputFormatter (avoids Markdown escaping of the marker brackets)
		p.setAttribute('data-chatdump-marker', '')
		p.textContent = text
		container.appendChild(p)
	}
	pieces.forEach((el) => {
		if (taken.some((parent) => parent.contains(el))) {
			return
		}
		taken.push(el)
		if (el.classList.contains('standard-markdown')) {
			container.appendChild(el)
			lastMarker = ''
		} else if (el.getAttribute('data-testid') === 'TurnStatus') {
			// First row only: action and subject, e.g., "Loaded skill" "house-style"
			const row = el.querySelector('.cds-row-line') || el
			const labels = [...row.querySelectorAll('.cds-row-truncate')].map((l) => l.textContent.trim()).filter(Boolean)
			if (labels.length) addMarker(_marker(t('tool'), labels.join(' ')))
		} else if (el.tagName === 'BUTTON') {
			const label = el.querySelector('[class*="truncate"]') || el
			addMarker(_marker(t('tool'), label.textContent || ''))
		} else {
			const title = el.querySelector('[class*="flex-col"]')
			const text = ((title || el).textContent || '').replace(/\s+/g, ' ').trim()
			if (text) {
				addMarker(_marker(t('artifact'), text))
			}
		}
	})
	return container
}

/** @type {ParserModule} */
const ClaudeParser = {
	name: 'claude',
	hosts: ['claude.ai', 'www.claude.ai'],
	matches: (hostname) => ClaudeParser.hosts.includes(hostname),

	/**
	 * API-based extraction. claude.ai virtualizes the message list (only the
	 * last ~12 messages exist in the DOM), so a complete export is only
	 * possible through the same-origin conversation API. Returns null or throws
	 * when the conversation UUID or the API is unavailable (test harnesses,
	 * logged-out pages, endpoint changes), letting ChatDump fall back to DOM
	 * parsing; the error message becomes the reason in the export notice.
	 * @returns {Promise<RemoteConversation|null>}
	 */
	parseRemote: async (context) => {
		const signal = context && context.signal
		if (typeof fetch !== 'function') {
			return null
		}
		const pathMatch = window.location.pathname.match(CONVERSATION_PATH)
		const data = pathMatch ? await _fetchByPath(pathMatch[1], signal) : await _fetchByRequests(signal)
		if (!data) {
			return null
		}

		const items = []
		let promptNum = 0
		let responseNum = 0
		for (const message of data.chat_messages) {
			if (message.sender === 'human') {
				const human = _humanMarkdown(message)
				items.push(createConversationItem({ role: 'PROMPT', num: ++promptNum, markdown: human.markdown, attachments: human.attachments, meta: _meta(message) }))
			} else if (message.sender === 'assistant') {
				items.push(createConversationItem({ role: 'RESPONSE', num: ++responseNum, markdown: _assistantMarkdown(message), meta: _meta(message) }))
			}
		}
		return {
			title: data.name || document.title,
			items,
			source: 'api',
			models: unique(items.reduce((all, i) => all.concat(i.meta.models), [])),
			defaultModel: modelId(data.model) || undefined,
		}
	},

	parse: (body) => {
		const conversations = []

		// Select both user messages and Claude responses in a single query to preserve DOM order
		const selector = '[data-testid="user-message"], [data-testid="assistant-message"], [data-is-streaming]'
		let promptNum = 0
		let responseNum = 0

		body.querySelectorAll(selector).forEach((n) => {
			_unwrapCode(n)
			if (n.getAttribute('data-testid') === 'user-message') {
				conversations.push(
					createConversationItem({
						role: 'PROMPT',
						num: ++promptNum,
						content: n,
						// Claude prompts render pasted code as <pre><code>: convert
						// through Turndown so fences survive, instead of innerText
						richText: true,
						attachments: _domAttachments(n),
					}),
				)
			} else {
				conversations.push(
					createConversationItem({
						role: 'RESPONSE',
						num: ++responseNum,
						// Older pages: the response is a child of the streaming container
						content: _domResponseContent(n.querySelector(':scope > .font-claude-response') || n),
					}),
				)
			}
		})

		return conversations
	},
}

export default ClaudeParser
