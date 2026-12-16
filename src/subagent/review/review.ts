import {StringEnum} from '@earendil-works/pi-ai'
import {dirname, join} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'
import {getAgentDir, loadProjectContextFiles} from '@earendil-works/pi-coding-agent'
import {Type} from 'typebox'

import {estimateTaskTokens, fits} from '../budget'
import {describe} from '../describe'
import type {SubagentDetails} from '../progress'
import {SubagentErrors, subagentsTool, unlessAborted} from '../subagent'
import {collect, fromRoot, renderChange, titleOf} from './change'
import type {Change, Exec} from './change'
import {placeText, sourceOf} from './finding'
import type {Finding, Rule} from './finding'
import {breaksOf, grouped} from './group'
import type {Group, Reviewer} from './group'
import {historyOf} from './history'
import {pastReviews, rejectedBefore, rejectedBugs, stillUpheld, withRejected} from './rejected'
import type {Bug, Review, Upheld} from './rejected'
import {entryOf, report} from './report'
import type {Entry} from './report'
import {
    bugsTask,
    commentsTask,
    historyTask,
    reviewPrompt,
    reviewToolText,
    rulesTask,
    rulesText
} from './reviewers'
import {check, reviewAs} from './round'
import type {Reviewed, Round} from './round'
import {stagesOf} from './stages'
import type {Stages} from './stages'

enum ReviewErrors {
    TooBig = 'Review failed: the change is too big for the subagent model context window. Review it in parts with files. Tokens: ',
    Failed = 'Review failed: '
}

const reviewName = 'subagent-review'
const noHistory = ', without its history, which does not fit in the model context'
const fakeQuote = 'Check: its lines could not be checked against the code'

type ReviewDetails = SubagentDetails & {review: Review}

const optionalText = (description: string) => Type.Optional(Type.String({description}))
const parameters = Type.Object({
    target: Type.Optional(
        StringEnum(['uncommitted', 'last-commit', 'branch'] as const, {
            description: reviewToolText.target
        })
    ),
    since: optionalText(reviewToolText.since),
    files: Type.Optional(Type.Array(Type.String(), {description: reviewToolText.files})),
    rejected: Type.Optional(
        Type.Array(
            Type.Object({
                bug: Type.String({description: reviewToolText.bug}),
                file: Type.String({description: reviewToolText.file}),
                quote: Type.String({description: reviewToolText.quote})
            }),
            {description: reviewToolText.rejected}
        )
    )
})

const rulesFor = ({root, files}: Change): Rule[] => {
    const folders = new Set(files.map(file => dirname(join(root, file.path))))
    const found = [...folders].flatMap(cwd =>
        loadProjectContextFiles({cwd, agentDir: getAgentDir()})
    )
    const texts = new Map(found.map(({path, content}) => [fromRoot(root, path), content]))
    return [...texts].map(([path, text]) => ({path, text}))
}

type Task = {by: Reviewer; task: string}

const tasksOf = (rules: Rule[], history: string | undefined): Task[] => [
    {by: 'bugs', task: bugsTask},
    {by: 'comments', task: commentsTask},
    ...(history === undefined ?
        []
    :   [{by: 'history' as const, task: `${history}\n${historyTask}`}]),
    ...(rules.length === 0 ?
        []
    :   [{by: 'rules' as const, task: `${rulesText(rules)}\n${rulesTask}`}])
]

const reviewAll = async (
    round: Round,
    tasks: Task[],
    stages: Stages
): Promise<Reviewed & {failures: string[]}> => {
    const finished = stages.count('reviewers done', tasks.length)
    const settled = await Promise.allSettled(
        tasks.map(({by, task}) => reviewAs(round, by, task).finally(finished))
    )
    const failures = settled.flatMap((result, index) =>
        result.status === 'rejected' ?
            [`the ${tasks[index]?.by ?? ''} reviewer failed (${describe(result.reason)})`]
        :   []
    )
    unlessAborted(round.signal, failures)

    if (failures.length === tasks.length) throw new Error(ReviewErrors.Failed + failures.join('; '))

    const reviewed = settled.flatMap(result =>
        result.status === 'fulfilled' ? [result.value] : []
    )
    return {
        failures,
        real: reviewed.flatMap(({real}) => real),
        unreal: reviewed.flatMap(({unreal}) => unreal)
    }
}

const rejectedNotes = ({proofs}: Group): string[] => [
    ...new Set(proofs.map(({path, quote}) => `Rejected before: ${path} | ${quote}`))
]

type Judged = {entry: Entry; bug?: Bug; upheld?: Upheld[]; failure?: string}

const judge = async (round: Round, group: Group): Promise<Judged> => {
    const {holds, why, failed} = await check(round, group)
    const entry = entryOf(holds ? 'bug' : 'speculation', group, `Check: ${why}`)
    const {cause, found, proofs} = group

    if (holds) return {entry, bug: {cause, claims: found.map(({finding}) => finding)}}
    if (failed === 'error') return {entry, failure: `the check of ${placeText(cause)} failed`}
    if (failed === 'proof') return {entry}
    return {entry, upheld: proofs.map(proof => ({cause, breaks: breaksOf(group), proof}))}
}

const judgeAll = async (
    round: Round,
    groups: Group[],
    upheld: Upheld[],
    stages: Stages
): Promise<Judged[]> => {
    const known = groups.map(group => {
        const {proofs, settled} = rejectedBefore(group, upheld)
        return {group: {...group, proofs: [...group.proofs, ...proofs]}, settled}
    })
    const open = known.filter(({group, settled}) => group.cause.changed && !settled).length
    const checked = open === 0 ? undefined : stages.count('claims checked', open)

    return Promise.all(
        known.map(async ({group, settled}) => {
            if (!group.cause.changed) return {entry: entryOf('pre-existing', group)}
            if (settled) return {entry: entryOf('speculation', group, ...rejectedNotes(group))}
            return judge(round, group).finally(checked)
        })
    )
}

const fakeEntry = (finding: Finding): Entry => {
    const cause = {...finding.cause, changed: false, alone: true, around: ''}
    return entryOf('speculation', {cause, found: [{finding, cause}], proofs: []}, fakeQuote)
}

const reviewDefinition = (exec: Exec) =>
    subagentsTool({
        name: reviewName,
        config: 'subagent',
        label: 'Subagent Review',
        description: reviewToolText.description,
        parameters,
        title: titleOf,
        run: async (params, signal, onUpdate, configured, ctx) => {
            const {model} = configured

            if (model === undefined) throw new Error(SubagentErrors.NoModel)

            const startedAt = performance.now()
            const change = await collect(exec, configured.cwd, params, signal)
            const source = sourceOf(change.root, signal)
            const past = pastReviews(ctx, reviewName)
            const rejected = await rejectedBugs(
                past,
                params.rejected ?? [],
                {root: change.root, cwd: configured.cwd},
                source
            )
            const head = renderChange(change)

            if (!fits(head, model))
                throw new Error(ReviewErrors.TooBig + String(estimateTaskTokens(head)))

            const stages = stagesOf(onUpdate)
            const round: Round = {
                change,
                source,
                head,
                rules: rulesFor(change),
                options: {...configured, cwd: change.root, prompt: reviewPrompt},
                signal,
                watch: stages.watch
            }
            const beside = (text: string): boolean => fits(`${head}\n${text}`, model)
            const history = await historyOf(change, beside)
            const leftOut = history !== undefined && !beside(history)
            const {real, unreal, failures} = await reviewAll(
                round,
                tasksOf(round.rules, leftOut ? undefined : history),
                stages
            )
            const claims = await withRejected(
                grouped(real.filter(({finding}) => finding.rule === undefined)),
                rejected,
                change,
                source
            )
            const kept = await stillUpheld(past, source)
            const judged = await judgeAll(round, claims, kept, stages)
            const listed = [
                ...judged.map(({entry}) => entry),
                ...grouped(real.filter(({finding}) => finding.rule !== undefined)).map(group =>
                    entryOf(group.cause.changed ? 'nit' : 'pre-existing', group)
                ),
                ...unreal.map(fakeEntry)
            ]
            const text = report(
                leftOut ? `${change.label}${noHistory}` : change.label,
                [...failures, ...judged.flatMap(({failure}) => failure ?? [])],
                listed
            )
            const review: Review = {
                bugs: judged.flatMap(({bug}) => bug ?? []),
                upheld: judged.flatMap(({upheld}) => upheld ?? [])
            }
            return {
                text,
                details: {
                    // A reviewer answered, so a turn has ended.
                    ...(stages.total() as SubagentDetails),
                    lastAssistantText: text,
                    elapsedMs: performance.now() - startedAt,
                    review
                }
            }
        }
    })

export default function (pi: ExtensionAPI) {
    pi.registerTool(reviewDefinition((command, args, options) => pi.exec(command, args, options)))
}

export {reviewDefinition, ReviewErrors, reviewName}
export type {ReviewDetails}
