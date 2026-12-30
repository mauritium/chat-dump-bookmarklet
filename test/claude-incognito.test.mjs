/** Claude incognito chats (no UUID in the URL) and the DOM fallback for the page markup of December 2026. */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mockFetch, exportAll, claudeRoutes, CLAUDE_ID, CLAUDE_ORG } from './helpers.mjs'

const INCOGNITO = 'https://claude.ai/new?incognito'
const OTHER_ID = '99999999-2222-3333-4444-555555555555'
const text = (sender, value) => ({ sender, content: [{ type: 'text', text: value }] })
const conversation = {
	name: '',
	chat_messages: [text('human', 'Say **hello**'), text('assistant', 'API hello'), text('human', 'Show Python'), text('assistant', 'API code')],
}
const apiPath = (id) => `/api/organizations/${CLAUDE_ORG}/chat_conversations/${id}`
const query = '?tree=True&rendering_mode=messages&render_all_tools=true'

const prompt = (html) => `<article><h3 class="sr-only">You said</h3><div data-cds="UserMessage"><div data-testid="user-message">${html}</div></div></article>`
const response = (html) => `<article><div data-cds="AssistantMessage" data-testid="assistant-message" data-is-streaming="false">
	<h3 class="sr-only">Claude responded</h3>${html}
	<div data-testid="message-actions"><button>Copy</button><time><span>10:00</span></time></div></div></article>`
const prose = (html) => `<div data-reply-words="true"><div data-cds="Prose" class="prose"><div class="standard-markdown">${html}</div></div></div>`
const status = `<div data-testid="TurnStatus" class="group/status"><div class="cds-row-line group/status-line">
	<span class="cds-row-label"><span class="cds-row-truncate">Loaded skill</span></span><span data-cds-row-subject="" class="cds-row-truncate">house-style</span></div></div>`
const code = `<div data-not-prose=""><div role="group" aria-label="python code"><div><button>Copy</button></div><div data-chrome="">python</div>
	<div><pre class="code-block__code"><code class="language-python"><span>x = 1\nprint(x)</span></code></pre></div></div></div>`
const page =
	prompt('<p>Say <strong>hello</strong></p>') + response(status + prose('<p>DOM hello</p>')) + prompt('<p>Show Python</p>') + response(prose(`<p>DOM code</p>${code}`))

/** Runs an export on an incognito page that has requested the given paths. */
async function run({ routes = {}, requested = [], html = page }) {
	mock.method(performance, 'getEntriesByType', () => requested.map((path) => ({ name: new URL(path, INCOGNITO).href })))
	let calls
	const result = await exportAll((dom) => {
		calls = mockFetch(routes)
		dom.window.document.body.innerHTML = html
	}, INCOGNITO)
	return { ...result, calls }
}

test('incognito: the conversation is found through the requests of the page', async () => {
	const { md } = await run({ routes: claudeRoutes(conversation), requested: [`${apiPath(CLAUDE_ID)}/composer_notices`] })
	assert.match(md, /API hello[\s\S]*Human Prompt 2[\s\S]*API code/)
	assert.doesNotMatch(md, /Export notice|DOM hello/)
})

test('incognito: a different chat opened later in the tab is not exported', async () => {
	const other = { chat_messages: [text('human', 'Unrelated'), text('assistant', 'WRONG CHAT')] }
	const routes = { ...claudeRoutes(conversation), [apiPath(OTHER_ID) + query]: other }
	const found = await run({ routes, requested: [apiPath(CLAUDE_ID), apiPath(OTHER_ID)] })
	assert.match(found.md, /API hello/)
	assert.doesNotMatch(found.md, /WRONG CHAT/)

	const missing = await run({ routes, requested: [apiPath(OTHER_ID)] })
	assert.match(missing.md, /do not match the page[\s\S]*DOM hello/)
	assert.doesNotMatch(missing.md, /WRONG CHAT/)
})

test('incognito: requests to another origin are ignored', async () => {
	const { md, calls } = await run({ routes: claudeRoutes(conversation), requested: [`https://evil.example${apiPath(CLAUDE_ID)}`] })
	assert.equal(calls.length, 0)
	assert.match(md, /no conversation ID in the page URL or its requests/)
})

test('DOM fallback: current markup yields prompts, responses, tool status and code', async () => {
	const { md, html } = await run({ requested: [apiPath(CLAUDE_ID)] })
	assert.match(md, /API retrieval failed: API returned 404/)
	assert.doesNotMatch(md, new RegExp(`${CLAUDE_ORG}|${CLAUDE_ID}`))
	assert.match(md, /## Human Prompt 1\s+Say \*\*hello\*\*\s+## LLM Response 1[\s\S]*DOM hello[\s\S]*## Human Prompt 2/)
	// Its position is not checked: jsdom's querySelectorAll breaks document order for this selector list
	assert.match(md, /\n> \[Tool: Loaded skill house-style\]\n/)
	assert.match(md, /DOM code\s+```python\nx = 1\nprint\(x\)\n```/)
	assert.doesNotMatch(md, /Claude responded|10:00|Copy/)
	assert.match(html, /<pre><code>[\s\S]*print\(x\)/)
})

test('DOM fallback: the older markup still works', async () => {
	const { md } = await run({ html: `${prompt('<p>Hi</p>')}<div data-is-streaming="false"><div class="font-claude-response"><div class="standard-markdown"><p>Old</p></div></div></div>` })
	assert.match(md, /LLM Response 1\s+Old/)
	assert.doesNotMatch(md, /LLM Response 2|No responses/)
})

test('DOM fallback: an export without responses says so', async () => {
	const { md } = await run({ html: prompt('<p>Hi</p>') })
	assert.match(md, /No responses were found on the page/)
})
