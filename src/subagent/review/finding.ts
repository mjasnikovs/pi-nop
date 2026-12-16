import {isAbsolute, join} from 'node:path'

import {labelled, missingFrom, normalize, normalizeLine, unmarked} from '../answer'
import {textOf} from '../disk'
import {fromRoot, headRow, lines} from './change'
import type {Change, Row} from './change'

/** A line of code a reviewer names: where it is and what it says. */
type Place = {path: string; line: number; quote: string; deleted?: true}
type Proof = {path: string; quote: string}
type Finding = {claim: string; cause: Place; breaks?: Place; rule?: Proof}
/** A rule file that applies to the change. */
type Rule = {path: string; text: string}

/** A place found in the code, with the line as the file has it. */
type Found = Place & {
    /** The change added, deleted or moved this line, or whole files are reviewed. */
    changed: boolean
    /** No other line of the file has this text. */
    alone: boolean
    /** The lines before and after it, which tell equal lines apart. */
    around: string
}

const none = 'NONE'
const marked = /^[-+ ]?\d+\|\s?/
const placeRow = /^`?(.+?):[-+]?(\d+)(?:-\d+)?`?\s*(?:\(deleted\))?\s*\|\s?(.*)$/
const ruleRow = /^`?([^|]+?)`?\s*\|\s?(.+)$/

const placeOf = (row: string | undefined): Place | undefined => {
    const [, path, line, quote] = placeRow.exec(row ?? '') ?? []

    if (path === undefined || line === undefined || quote === undefined) return undefined
    return {path, line: Number(line), quote: quote.replace(marked, '')}
}

const ruleOf = (row: string | undefined): Proof | undefined => {
    const [, path, quote] = ruleRow.exec(row ?? '') ?? []
    return path === undefined || quote === undefined ? undefined : {path, quote}
}

const blockOf = (rows: string[]): Finding | undefined => {
    const value = (label: string): string | undefined =>
        rows.map(row => labelled(row, label, '')).find(text => text !== undefined)
    const end = rows.findIndex(row => labelled(row, 'CAUSE', '') !== undefined)
    const claim = [value('FINDING') ?? '', ...rows.slice(1, end)].join(' ').trim()
    const cause = placeOf(value('CAUSE'))
    const breaks = placeOf(value('BREAKS'))
    const rule = ruleOf(value('RULE'))

    if (claim === '' || cause === undefined) return undefined
    if (breaks === undefined && rule === undefined) return undefined
    return {claim, cause, breaks, rule}
}

/** Undefined when the reply is neither NONE nor findings in the layout. */
const parseFindings = (text: string): Finding[] | undefined => {
    const rows = text
        .split('\n')
        .map(row => row.trim())
        .filter(row => row !== '')
    const starts = rows.flatMap((row, index) =>
        labelled(row, 'FINDING', '') === undefined ? [] : [index]
    )

    if (starts.length === 0) return rows.some(row => unmarked(row) === none) ? [] : undefined

    const found = starts.map((start, index) => blockOf(rows.slice(start, starts[index + 1])))
    const whole = found.filter(finding => finding !== undefined)
    return whole.length === found.length ? whole : undefined
}

/** Reads a file once, so every check in a round sees the same text. */
type Source = (path: string) => Promise<string[] | undefined>

const sourceOf = (root: string, signal?: AbortSignal): Source => {
    const read = new Map<string, Promise<string[] | undefined>>()

    return path => {
        const known = read.get(path)
        if (known !== undefined) return known

        const text = textOf(join(root, path), signal).then(found =>
            found === undefined ? undefined : lines(found)
        )
        read.set(path, text)
        return text
    }
}

const inside = (root: string, path: string): string =>
    isAbsolute(path) ? fromRoot(root, path) : path.replace(/^\.\//, '')

/** A reviewer may name a moved file by its old path. Another file can be there now. */
const pathNow = async (change: Change, source: Source, path: string): Promise<string> =>
    (await source(path)) === undefined ?
        (change.files.find(file => file.old === path)?.path ?? path)
    :   path

const hunkRows = (change: Change, path: string): Row[] =>
    change.files
        .filter(file => file.path === path || file.old === path)
        .flatMap(file => file.hunks.flatMap(({rows}) => rows))

const locate = async (
    change: Change,
    source: Source,
    place: Place & {around?: string}
): Promise<Found | undefined> => {
    const path = await pathNow(change, source, inside(change.root, place.path))
    const rows = hunkRows(change, path)
    const added = new Set(rows.filter(row => row.mark === '+').map(row => row.line))
    // Named files have no diff, so no line there is older than the change.
    const named = change.base === undefined
    // Moving a file can break any line of it, and whatever names its old place.
    const renamed = change.files.find(file => file.path === path && file.old !== path)
    const onDisk = ((await source(path)) ?? []).map((quote, index) => ({
        line: index + 1,
        quote,
        changed: named || renamed !== undefined || added.has(index + 1)
    }))
    const deleted = rows
        .filter(row => row.mark === '-')
        .map(row => ({line: row.line, quote: row.text, changed: true, deleted: true as const}))
    // Only the head row shows a move, so that is the row a reviewer names as its cause.
    const isHead =
        renamed !== undefined && normalizeLine(headRow(renamed)) === normalizeLine(place.quote)
    const {line: near, quote} = isHead ? {line: 1, quote: onDisk[0]?.quote ?? ''} : place
    const wanted = normalizeLine(quote)
    const same = [onDisk, deleted].flatMap(all =>
        all.flatMap((row, index) => {
            const around = [all[index - 1], all[index + 1]]
                .map(next => normalizeLine(next?.quote ?? ''))
                .join('\n')
            return normalizeLine(row.quote) === wanted ? [{...row, around}] : []
        })
    )
    const moved = (around: string): number => Number(around !== place.around)
    const away = (line: number): number => Math.abs(line - near)
    const nearest = same.toSorted(
        (left, right) =>
            moved(left.around) - moved(right.around)
            || away(left.line) - away(right.line)
            || Number(right.changed) - Number(left.changed)
    )[0]

    if (nearest === undefined) return undefined
    // A lone bracket is on many lines, so only its exact line says where it is.
    if (!/[\p{L}\p{N}]/u.test(wanted) && nearest.line !== near) return undefined
    return {...nearest, path, alone: same.length === 1}
}

// A quote of prose or of several lines may start or end anywhere.
const quoted = (quote: string, text: string): boolean =>
    normalize(quote) !== '' && missingFrom([quote], [{text, wholeLines: false}]).length === 0

const holds = async (source: Source, {path, quote}: Proof): Promise<boolean> => {
    const text = await source(path)
    return text !== undefined && quoted(quote, text.join('\n'))
}

const ruleHolds = (rules: Rule[], {path, quote}: Proof, root: string): boolean =>
    rules.some(rule => rule.path === inside(root, path) && quoted(quote, rule.text))

const placeText = ({path, line, quote, deleted}: Place): string =>
    `${path}:${String(line)}${deleted === true ? ' (deleted)' : ''} | ${quote.trim()}`

export {holds, inside, locate, none, parseFindings, placeOf, placeText, ruleHolds, sourceOf}
export type {Finding, Found, Place, Proof, Rule, Source}
