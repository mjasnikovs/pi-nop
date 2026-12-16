import {placeText} from './finding'
import type {Group} from './group'
import {placesOf} from './group'

type Label = 'bug' | 'nit' | 'speculation' | 'pre-existing'
type Entry = {label: Label; place: string; claims: string[]; notes: string[]}

const entryOf = (label: Label, group: Group, ...notes: string[]): Entry => ({
    label,
    place: placeText(group.cause),
    claims: [...new Set(group.found.map(({finding}) => finding.claim))],
    notes: [
        ...new Set(placesOf(group).map(place => `Breaks: ${place}`)),
        ...new Set(
            group.found.flatMap(({finding: {rule}}) =>
                rule === undefined ? [] : [`Rule: ${rule.path} | ${rule.quote}`]
            )
        ),
        ...notes
    ]
})

const titles: [Label, string][] = [
    ['bug', 'BUGS'],
    ['nit', 'NITS'],
    ['speculation', 'SPECULATIONS, not confirmed'],
    ['pre-existing', 'PRE-EXISTING, not caused by this change']
]

const rowsOf = ({place, claims, notes}: Entry, index: number): string[] => [
    `${String(index + 1)}. ${place}`,
    ...[...claims, ...notes].map(line => `   ${line}`)
]

const sectionOf = (title: string, entries: Entry[]): string =>
    [`${title}: ${String(entries.length)}`, ...entries.flatMap(rowsOf)].join('\n')

/** A failed reviewer may have missed a bug, so only a whole round says that there is none. */
const report = (label: string, failures: string[], entries: Entry[]): string => {
    const clean = failures.length === 0 && entries.every(entry => entry.label !== 'bug')
    const sections = titles.flatMap(([kind, title]) => {
        const listed = entries.filter(entry => entry.label === kind)
        return listed.length === 0 ? [] : [sectionOf(title, listed)]
    })

    return [
        `Reviewed ${label}.`,
        ...failures.map(failure => `NOT COMPLETE: ${failure}. Run the review again.`),
        ...(clean ? ['BUGS: none'] : []),
        ...sections
    ].join('\n\n')
}

export {entryOf, report}
export type {Entry}
