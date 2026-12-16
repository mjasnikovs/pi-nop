import {describe} from '../describe'
import {runSubagent, unlessAborted} from '../subagent'
import type {SubagentOptions, SubagentUpdate} from '../subagent'
import type {Change} from './change'
import {locate, parseFindings, placeOf, ruleHolds} from './finding'
import type {Finding, Rule, Source} from './finding'
import type {Group, Real, Reviewer} from './group'
import {checkerTask, claimText, layoutNote, notThere, parseVerdict, verdictNote} from './reviewers'

const noLayout = 'its answer was not in the layout'
const noProof = 'the check gave no proof from the code'

type Round = {
    change: Change
    source: Source
    rules: Rule[]
    /** The change as every reviewer and checker reads it. */
    head: string
    options: SubagentOptions
    signal: AbortSignal | undefined
    /** Progress for one more run. */
    watch: () => SubagentUpdate
}

const inspect = async (
    {change, source, rules}: Round,
    finding: Finding,
    by: Reviewer
): Promise<Real | {fault: string}> => {
    const cause = await locate(change, source, finding.cause)

    if (cause === undefined) return {fault: notThere(finding.cause)}

    if (by === 'rules') {
        if (finding.rule === undefined) return {fault: layoutNote}
        if (!ruleHolds(rules, finding.rule, change.root)) return {fault: notThere(finding.rule)}
        return {finding: {...finding, cause}, cause}
    }

    if (finding.breaks === undefined) return {fault: layoutNote}

    const breaks = await locate(change, source, finding.breaks)

    if (breaks === undefined) return {fault: notThere(finding.breaks)}

    const rule = rules.some(({path}) => path === breaks.path) ? breaks : undefined
    return {finding: {...finding, cause, breaks, rule}, cause, breaks}
}

type Reviewed = {real: Real[]; unreal: Finding[]}

const reviewAs = async (round: Round, by: Reviewer, task: string): Promise<Reviewed> => {
    const inspected = (findings: Finding[]) =>
        Promise.all(findings.map(finding => inspect(round, finding, by)))

    const sendBack = async (answer: string): Promise<string | undefined> => {
        const findings = parseFindings(answer)

        if (findings === undefined) return layoutNote
        return (await inspected(findings)).find(result => 'fault' in result)?.fault
    }

    const {text} = await runSubagent(
        `${round.head}\n${task}`,
        round.signal,
        round.watch(),
        round.options,
        sendBack
    )
    const findings = parseFindings(text)

    if (findings === undefined) throw new Error(noLayout)

    const results = await inspected(findings)
    return {
        real: results.flatMap(result => ('fault' in result ? [] : [result])),
        unreal: findings.filter((_finding, index) => 'fault' in (results[index] ?? {}))
    }
}

/** `failed`: the checker ran into an error or gave no proof, so it ruled on nothing. */
type Verdict = {holds: boolean; why: string; failed?: 'error' | 'proof'}

/** A ruling counts only with a line that is in the code. A model can clear a bug with an invented one. */
const check = async (round: Round, group: Group): Promise<Verdict> => {
    const claims = group.found.map(({finding}) => finding)
    const task = [round.head, ...claimText(claims, group.proofs), checkerTask].join('\n')

    const faultIn = async (answer: string): Promise<string | undefined> => {
        const verdict = parseVerdict(answer)

        if (verdict === undefined) return verdictNote
        const place = placeOf(verdict.evidence)

        if (place === undefined) return verdictNote
        if ((await locate(round.change, round.source, place)) === undefined) return notThere(place)
        return undefined
    }

    try {
        const {text} = await runSubagent(task, round.signal, round.watch(), round.options, faultIn)
        const verdict = parseVerdict(text)

        if (verdict === undefined) throw new Error(noLayout)
        if ((await faultIn(text)) !== undefined)
            return {holds: false, why: noProof, failed: 'proof'}
        return verdict
    } catch (error) {
        unlessAborted(round.signal, error)
        return {holds: false, why: `the check failed: ${describe(error)}`, failed: 'error'}
    }
}

export {check, noLayout, noProof, reviewAs}
export type {Reviewed, Round}
