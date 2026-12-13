import {formatSize} from '@earendil-works/pi-coding-agent'
import {isProbablyReaderable, Readability} from '@mozilla/readability'
import {parseHTML} from 'linkedom'
import TurndownService from 'turndown'
import {tables} from 'turndown-plugin-gfm'

import type {Source} from '../answer'
import {FetchErrors} from './errors'
import {pdfText, quotable} from './pdf'

enum ContentKind {
    Html,
    Text,
    Sniff,
    Pdf,
    Unsupported
}

/** The fields read off a turndown node. Its DOM types are not in this tsconfig lib. */
type RuleNode = {
    nodeName: string
    textContent: string | null
    firstChild: {nodeName: string} | null
    getAttribute(name: string): string | null
}

const fields = new Set(['INPUT', 'SELECT', 'TEXTAREA'])
const isField = (node: RuleNode): boolean => fields.has(node.nodeName)
const field = (node: RuleNode): string =>
    `[${node.nodeName.toLowerCase()} name="${node.getAttribute('name') ?? ''}"]`

const formLine = (node: RuleNode): string => {
    const method = (node.getAttribute('method') ?? 'get').toLowerCase()
    return `Form (method=${method}, action=${node.getAttribute('action') ?? ''})`
}

const blank = (node: RuleNode): string => {
    if (isField(node)) return field(node)
    return node.nodeName === 'FORM' ? `\n\n${formLine(node)}\n\n` : ''
}

const turndown = new TurndownService({
    codeBlockStyle: 'fenced',
    headingStyle: 'atx',
    bulletListMarker: '-',
    // Turndown drops empty elements before rules run, and fields are usually empty.
    blankReplacement: (_content, node: RuleNode) => blank(node)
}).use(tables)
turndown.remove(['script', 'style', 'noscript', 'template'])
// Turndown only fences <pre><code>; a bare <pre> would be escaped as prose.
turndown.addRule('barePre', {
    filter: (node: RuleNode) => node.nodeName === 'PRE' && node.firstChild?.nodeName !== 'CODE',
    replacement: (_content, node: RuleNode) => `\n\n\`\`\`\n${node.textContent ?? ''}\n\`\`\`\n\n`
})

turndown.addRule('form', {
    filter: 'form',
    replacement: (content, node: RuleNode) => `\n\n${formLine(node)}\n\n${content}\n\n`
})

turndown.addRule('field', {
    filter: (node: RuleNode) => isField(node),
    replacement: (_content, node: RuleNode) => field(node)
})

const textMimes = new Set([
    'application/json',
    'application/xml',
    'application/javascript',
    'application/x-javascript',
    'application/ecmascript',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
    'application/x-sh',
    'application/x-ndjson',
    'application/sql'
])

// The names freedesktop shared-mime-info lists for PDF.
const pdfMimes = new Set([
    'application/pdf',
    'application/x-pdf',
    'application/acrobat',
    'application/nappdf',
    'image/pdf'
])

const mimeOf = (contentType: string): string => contentType.split(';')[0].trim().toLowerCase()

const classify = (contentType: string): ContentKind => {
    const mime = mimeOf(contentType)

    if (mime === 'text/html' || mime === 'application/xhtml+xml') return ContentKind.Html
    if (mime === '' || mime.startsWith('text/')) return ContentKind.Text
    if (mime.endsWith('+json') || mime.endsWith('+xml')) return ContentKind.Text
    if (textMimes.has(mime)) return ContentKind.Text
    if (pdfMimes.has(mime)) return ContentKind.Pdf
    if (mime === 'application/octet-stream') return ContentKind.Sniff
    return ContentKind.Unsupported
}

type Charset = ConstructorParameters<typeof TextDecoder>[0]

const headerCharset = /charset=["']?([^;"'\s>]+)/i
const metaCharset = /<meta[^>]+charset=["']?([^;"'\s>]+)/i

const charsetIn = (pattern: RegExp, source: string): Charset | undefined =>
    pattern.exec(source)?.[1] as Charset | undefined

const utf8 = (bytes: Uint8Array): string | undefined => {
    try {
        return new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    } catch {
        return undefined
    }
}

// Undeclared non-UTF-8 text is nearly always Latin-1, which windows-1252 covers.
const decodeUndeclared = (bytes: Uint8Array): string =>
    utf8(bytes) ?? new TextDecoder('windows-1252').decode(bytes)

const decode = (bytes: Uint8Array, charset: Charset | undefined): string => {
    if (charset === undefined) return decodeUndeclared(bytes)

    try {
        return new TextDecoder(charset).decode(bytes)
    } catch {
        return decodeUndeclared(bytes)
    }
}

const decodeBody = (bytes: Uint8Array, contentType: string, kind: ContentKind): string => {
    const charset = charsetIn(headerCharset, contentType)
    const body = decode(bytes, charset)

    if (charset !== undefined || kind !== ContentKind.Html) return body

    const declared = charsetIn(metaCharset, body)
    return declared === undefined ? body : decode(bytes, declared)
}

const looksLikeText = (bytes: Uint8Array): boolean =>
    !bytes.includes(0) && utf8(bytes) !== undefined

// PDF readers look for the header in the first 1024 bytes and for %%EOF in the last 1024.
const pdfMarkWindow = 1024
const hasPdfHeader = (bytes: Uint8Array): boolean =>
    Buffer.from(bytes.subarray(0, pdfMarkWindow)).includes('%PDF-')
const hasPdfMarks = (bytes: Uint8Array): boolean =>
    hasPdfHeader(bytes) && Buffer.from(bytes.subarray(-pdfMarkWindow)).includes('%%EOF')

const sniffsAsPdf = (kind: ContentKind, contentType: string, bytes: Uint8Array): boolean => {
    const undeclared = kind === ContentKind.Sniff || mimeOf(contentType) === ''
    return undeclared && hasPdfMarks(bytes)
}

/** The fields read off the parsed document. Its DOM types are not in this tsconfig lib. */
type ParsedChild = {
    nodeName: string
    nodeType: number
    nodeValue: string | null
    childNodes: ParsedChild[]
    firstChild: ParsedChild | null
}
type ParsedElement = ParsedChild & {
    textContent: string
    remove(): void
    getAttribute(name: string): string | null
    replaceChildren(...nodes: ParsedChild[]): void
}
type ParsedNode = {querySelectorAll(selector: string): ParsedElement[]}
type ParsedDocument = ParsedNode & {
    title: string
    body: ParsedElement & ParsedNode & {innerHTML: string}
    createTextNode(text: string): ParsedChild
}

const textNode = 3
// Tags whose default display is not inline, per the HTML standard. innerText breaks the
// line around these, and textContent does not.
const lineTags = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'CAPTION',
    'DD',
    'DETAILS',
    'DIV',
    'DL',
    'DT',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'HR',
    'LI',
    'MAIN',
    'NAV',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'SUMMARY',
    'TABLE',
    'TBODY',
    'TFOOT',
    'THEAD',
    'TR',
    'UL'
])

const endLine = (text: string): string => (text === '' || text.endsWith('\n') ? text : text + '\n')

// A structural break is folded into a newline the text already carries.
const codeText = (node: ParsedChild): string => {
    let text = ''
    let broke = false

    for (const child of node.childNodes) {
        if (child.nodeType === textNode) {
            const value = child.nodeValue ?? ''
            text += broke && value.startsWith('\n') ? value.slice(1) : value
            broke = false
        } else if (child.nodeName === 'BR') {
            text += '\n'
            broke = false
        } else if (lineTags.has(child.nodeName)) {
            text = endLine(endLine(text) + codeText(child))
            broke = true
        } else {
            text += codeText(child)
        }
    }

    return text
}

// Highlighters mark code lines with tags, and turndown reads the block's textContent.
// The <code> child stays, so turndown still sees its language class.
const flattenCode = (document: ParsedDocument): void => {
    for (const block of document.body.querySelectorAll('pre, pre > code'))
        if (block.nodeName === 'CODE' || block.firstChild?.nodeName !== 'CODE')
            block.replaceChildren(document.createTextNode(codeText(block).replace(/\n$/, '')))
}

const parse = (html: string): ParsedDocument => {
    const {document} = parseHTML(html)
    return document as unknown as ParsedDocument
}

const structureTags = /<\/?(html|head|body)[^>]*>/gi
const wrap = (html: string): string => `<html><body>${html}</body></html>`

// linkedom leaves `body` empty unless <html>, <head> and <body> appear in textbook order,
// so anything else is flattened and wrapped again.
const parseLenient = (html: string): ParsedDocument => {
    const framed = /<html[\s>]/i.test(html) && /<body[\s>]/i.test(html)
    const document = parse(framed ? html : wrap(html))

    if (document.body.textContent.trim() !== '') return document
    return parse(wrap(html.replace(structureTags, '')))
}

// A <title> outside <head> lands in the body, where it would read as prose.
const takeTitle = (document: ParsedDocument): string => {
    const stray = document.body.querySelectorAll('title')
    const title = document.title || (stray[0]?.textContent ?? '')

    for (const node of stray) node.remove()
    return title.trim()
}

const refreshUrl = /url\s*=\s*["']?([^"']+)/i

const refreshTarget = (document: ParsedDocument): string | undefined => {
    const meta = document
        .querySelectorAll('meta')
        .find(node => node.getAttribute('http-equiv')?.toLowerCase() === 'refresh')
    return refreshUrl.exec(meta?.getAttribute('content') ?? '')?.[1].trim()
}

const mainContent = (document: ParsedDocument): string => {
    if (!isProbablyReaderable(document as never)) return document.body.innerHTML
    return new Readability(document as never).parse()?.content ?? document.body.innerHTML
}

type Digest = {
    text: string
    /** Where a meta refresh sends the reader, as written in the page. */
    refresh?: string
    /** More ways a quote may match the text, such as a PDF word split at a line end. */
    sources?: Source[]
}

const htmlToMarkdown = (html: string): Digest => {
    const document = parseLenient(html)
    flattenCode(document)
    const refresh = refreshTarget(document)
    const title = takeTitle(document)
    const markdown = turndown.turndown(mainContent(document)).trim()
    const text = [title === '' ? '' : `Title: ${title}`, markdown]
        .filter(part => part !== '')
        .join('\n\n')

    return refresh === undefined ? {text} : {text, refresh}
}

// MAGIC NUMBER: download cap. Claude Code WebFetch and mcp-fetch both stop at 10 MB.
// It fits large docs pages and most PDFs, and bounds memory before the token check runs.
const maxBytes = 10 * 1024 * 1024

const readBody = async (response: Response): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = []
    let size = 0

    if (response.body === null) return Buffer.concat(chunks)

    const stream: AsyncIterable<Uint8Array> = response.body

    for await (const chunk of stream) {
        size += chunk.byteLength

        if (size > maxBytes)
            throw new Error(FetchErrors.Failed + `page over ${formatSize(maxBytes)}`)
        chunks.push(chunk)
    }

    return Buffer.concat(chunks)
}

const unsupported = (contentType: string): Error =>
    new Error(FetchErrors.Failed + `unsupported content type ${contentType}` + FetchErrors.Final)

const pdfDigest = async (
    bytes: Uint8Array,
    contentType: string,
    signal?: AbortSignal
): Promise<Digest> => {
    if (!hasPdfHeader(bytes))
        throw new Error(FetchErrors.Failed + `served as ${contentType} but the body is not a PDF`)

    const text = await pdfText(bytes, maxBytes, signal)
    return {text, sources: [quotable(text)]}
}

const digest = async (response: Response, signal?: AbortSignal): Promise<Digest> => {
    const contentType = response.headers.get('content-type') ?? ''
    const kind = classify(contentType)

    if (kind === ContentKind.Unsupported) {
        await response.body?.cancel()
        throw unsupported(contentType)
    }

    const bytes = await readBody(response)

    if (kind === ContentKind.Pdf || sniffsAsPdf(kind, contentType, bytes))
        return pdfDigest(bytes, contentType, signal)
    if (kind === ContentKind.Sniff && !looksLikeText(bytes)) throw unsupported(contentType)

    const body = decodeBody(bytes, contentType, kind)
    const page = kind === ContentKind.Html ? htmlToMarkdown(body) : {text: body.trim()}

    if (page.text === '') throw new Error(FetchErrors.Failed + 'page has no readable text')
    return page
}

export {digest, maxBytes}
export type {Digest}
