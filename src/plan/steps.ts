import {createReadTool} from '@earendil-works/pi-coding-agent'
import {stripTerminalSequences} from '@earendil-works/pi-tui'
import Value from 'typebox/value'

import type {SendBack} from '../subagent/subagent'
import {regularFile} from './ask'
import {goalTask} from './goal'
import {handedTools, researchTools} from './research'

const stepsLabel = 'STEPS:'
const filesLabel = 'FILES:'
const factsLabel = 'FACTS:'
const verifyLabel = 'VERIFY:'
const labels = [stepsLabel, filesLabel, factsLabel, verifyLabel]
const stepsLayout = `${stepsLabel}
1. <one line per step>
${filesLabel}
- <path> (existing|new)
${factsLabel}
- <a fact a tool call told you> (<that tool>)
${verifyLabel}
- <the project's test command, nothing else on the line>`

// Every string the model sees here was measured as written (PLANNING_MODE.md, sections 12, 14, 20).
const stepsRules = `The questions are done.
You are planning, not implementing. Do not change any file.
Now plan the steps that reach the goal, in order. Read the code you need.
Whoever does the steps has these tools: ${handedTools.join(', ')}.
A step that needs one of them ends with its name in brackets, like (subagent-docs).
Under ${factsLabel} give what your ${researchTools.join(', ')} calls told you, each with that tool in brackets.
Answer with this layout and nothing else:
${stepsLayout}`
const currentLabel = 'Current steps:'

const note = (text: string): string =>
    `[SYSTEM NOTE: ${text} Answer again with this layout and nothing else:\n${stepsLayout}]`
const layoutNote = note('Your reply did not follow the layout, so it was not accepted.')

type PlanFile = {path: string; state: 'existing' | 'new'}
type Fact = {text: string; tool: string}
type Steps = {steps: string[]; files: PlanFile[]; facts: Fact[]; verify: string[]}

const misplacedNotes: Record<PlanFile['state'], (path: string) => string> = {
    existing: path =>
        note(`${path} is marked existing but is not on disk. Mark a file the plan creates as new.`),
    new: path => note(`${path} is marked new but is on disk. Mark it existing.`)
}

const stepRow = /^\d+[.)]\s+(.+)$/
const fileRow = /^-\s*(\S.*)\((existing|new)\)$/
// Models put the source at either end of the row, at times before a full stop.
const sourceLast = /\(([^()]+)\)\.?$/
const sourceFirst = /^\(([^()]+)\)\s*(\S.*)$/
const unmarked = (row: string): string => row.replace(/[`*]/g, '').trim()

const fileOf = (row: string): PlanFile | undefined => {
    const [, path, state] = fileRow.exec(row.replaceAll('`', '').trim()) ?? []

    if (path === undefined || (state !== 'existing' && state !== 'new')) return undefined
    // A path with a star is a glob: never on disk, so the new tag would let it through.
    return path.includes('*') ? undefined : {path: path.trim(), state}
}

// The space keeps a row like --coverage whole.
const dash = /^-(?:\s+|$)/
const wrapped = /^`([^`]*)`$/
const noCommand = /^(?:none|\(none\))?$/i
const fence = '```'
// Qwen ends a reply on a leaked closing tag, whole or cut: </parameter>, </tool_call>, </
const closingTag = /^<\/[\w-]*>?$/
const undashed = (row: string): string => row.replace(dash, '')
const notCommand = (row: string): boolean =>
    labels.includes(unmarked(row)) || undashed(row).startsWith(fence)

// A bare row beside dashed ones is text after the commands, not one more command.
const mixed = (rows: string[]): boolean => {
    const dashed = rows.filter(row => dash.test(row)).length

    return dashed > 0 && dashed < rows.length
}

// A bracket at either end can be text, so the one that names a research tool is the source.
const factOf = (row: string): Fact | undefined => {
    const body = undashed(row.replaceAll('`', '').trim())
    const end = sourceLast.exec(body)
    const text = end === null ? '' : body.slice(0, end.index).trim()
    const last = end?.[1] === undefined || text === '' ? undefined : {text, tool: end[1].trim()}
    const [, first, rest] = sourceFirst.exec(body) ?? []
    const lead =
        first === undefined || rest === undefined ? undefined : {text: rest, tool: first.trim()}

    if (last !== undefined && (lead === undefined || researchTools.includes(last.tool))) return last
    return lead
}

const commandOf = (row: string): string => {
    const bare = undashed(row)

    return (wrapped.exec(bare)?.[1] ?? bare).trim()
}

const parseSteps = (text: string): Steps | undefined => {
    const rows = text
        .split('\n')
        .map(row => stripTerminalSequences(row).trim())
        .filter(row => row !== '')
    const start = rows.findIndex(row => unmarked(row) === stepsLabel)
    const end = rows.findIndex((row, index) => index > start && unmarked(row) === filesLabel)
    const last = rows.findIndex((row, index) => index > end && unmarked(row) === verifyLabel)

    if (start === -1 || end === -1 || last === -1) return undefined

    const factsAt = rows.findIndex(
        (row, index) => index > end && index < last && unmarked(row) === factsLabel
    )
    const filesEnd = factsAt === -1 ? last : factsAt
    const factRows = factsAt === -1 ? [] : rows.slice(factsAt + 1, last)
    // A step keeps its backticks and stars: `export * from` must reach the main model whole.
    const steps = rows.slice(start + 1, end).map(row => stepRow.exec(row)?.[1])
    const files = rows.slice(end + 1, filesEnd).map(fileOf)
    const commands = rows.slice(last + 1).filter(row => !closingTag.test(row))
    const read = {
        steps: steps.filter(step => step !== undefined),
        files: files.filter(file => file !== undefined),
        // A row that names no source is no fact: models write "(none, no lookup was needed)" there.
        facts: factRows.map(factOf).filter(fact => fact !== undefined),
        verify: commands.map(commandOf).filter(command => !noCommand.test(command))
    }

    if (read.steps.length === 0 || read.steps.length < steps.length) return undefined
    if (read.files.length < files.length || commands.some(notCommand)) return undefined
    return mixed(commands) ? undefined : read
}

const onDisk = async (
    cwd: string,
    path: string,
    signal: AbortSignal | undefined
): Promise<boolean> => {
    // pi's read tool finds the file as the model's read did. It is not opened, so reading costs
    // nothing and a file the user may not read still counts.
    const read = createReadTool(cwd, {
        operations: {access: regularFile, readFile: () => Promise.resolve(Buffer.alloc(0))}
    })

    try {
        await read.execute(stepsLabel, {path}, signal)
        return true
    } catch {
        return false
    }
}

const misplaced = async (
    cwd: string,
    files: PlanFile[],
    signal: AbortSignal | undefined
): Promise<PlanFile | undefined> => {
    const there = await Promise.all(files.map(file => onDisk(cwd, file.path, signal)))

    // An aborted read fails like a missing file, so its answer says nothing about the disk.
    if (signal?.aborted) return undefined
    return files.find((file, index) => there[index] !== (file.state === 'existing'))
}

const unknownSource = (fact: Fact): string =>
    note(
        `The fact "${fact.text}" names ${fact.tool}, which is not one of ${researchTools.join(', ')}.`
    )
const unsourced = (fact: Fact): string =>
    note(
        `No ${fact.tool} call returned in this conversation, so "${fact.text}" has no source. `
            + `Call ${fact.tool} first, or drop the fact.`
    )

// A fresh session sees the saved plan and repeats the facts an earlier run or the user gave.
const unsaved = (facts: Fact[], kept: Fact[]): Fact[] =>
    facts.filter(fact => !kept.some(saved => Value.Equal(saved, fact)))

const planFault = (plan: Steps, ran: readonly string[], kept: Fact[]): string | undefined => {
    const fresh = unsaved(plan.facts, kept)
    const foreign = fresh.find(fact => !researchTools.includes(fact.tool))

    if (foreign !== undefined) return unknownSource(foreign)

    const unrun = fresh.find(fact => !ran.includes(fact.tool))
    return unrun === undefined ? undefined : unsourced(unrun)
}

const sourcedOnly = (plan: Steps, ran: readonly string[], kept: Fact[]): Steps => {
    const fresh = unsaved(plan.facts, kept)
    const sourced = (fact: Fact): boolean =>
        researchTools.includes(fact.tool) && ran.includes(fact.tool)

    return {...plan, facts: plan.facts.filter(fact => !fresh.includes(fact) || sourced(fact))}
}

/** `kept` are the saved plan's facts, which need no run in this session. */
const sendBackSteps =
    (cwd: string, signal: AbortSignal | undefined, kept: Fact[] = []): SendBack =>
    async (answer, ran) => {
        const plan = parseSteps(answer)

        if (plan === undefined) return layoutNote

        const wrong = await misplaced(cwd, plan.files, signal)

        if (wrong !== undefined) return misplacedNotes[wrong.state](wrong.path)
        return planFault(plan, ran, kept)
    }

// No label for an empty list: a plan saved before the part hands over as it did.
const verifyText = (verify: string[]): string[] =>
    verify.length === 0 ? [] : [verifyLabel, ...verify.map(command => `- ${command}`)]

const factsText = (facts: Fact[]): string[] =>
    facts.length === 0 ? [] : [factsLabel, ...facts.map(({text, tool}) => `- ${text} (${tool})`)]

const stepsText = ({steps, files, facts, verify}: Steps): string => {
    if (steps.length === 0) return ''
    return [
        stepsLabel,
        ...steps.map((step, index) => `${String(index + 1)}. ${step}`),
        filesLabel,
        ...files.map(({path, state}) => `- ${path} (${state})`),
        ...factsText(facts),
        ...verifyText(verify)
    ].join('\n')
}

// parseSteps refuses text with no VERIFY label, so an edit keeps it even with no command.
const editText = (plan: Steps): string =>
    plan.verify.length === 0 ? `${stepsText(plan)}\n${verifyLabel}` : stepsText(plan)

/** head is what a fresh session must be told first; a session that knows the goal gets none. */
const stepsTask = (
    head: string[],
    current: Steps & {changes: string[]},
    change?: string
): string => {
    const asked = change === undefined ? [] : [goalTask({change})]
    const earlier = current.changes.map(typed => goalTask({change: typed}))
    const known =
        head.length === 0 || change === undefined ?
            []
        :   [currentLabel, stepsText(current), ...earlier]
    const lead = [...head, ...known, ...asked]

    if (lead.length === 0) return stepsRules
    return [...lead, '', stepsRules].join('\n')
}

export {
    editText,
    layoutNote,
    misplaced,
    parseSteps,
    sendBackSteps,
    sourcedOnly,
    stepsLayout,
    stepsRules,
    stepsTask,
    stepsText
}
export type {Fact, PlanFile, Steps}
