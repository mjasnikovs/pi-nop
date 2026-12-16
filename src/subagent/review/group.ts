import {normalizeLine} from '../answer'
import {placeText} from './finding'
import type {Finding, Found, Proof} from './finding'

type Reviewer = 'rules' | 'bugs' | 'history' | 'comments'
/** A finding whose places are in the code. */
type Real = {finding: Finding; cause: Found; breaks?: Found}
/** The findings on one cause line, with the code that the author says disproves them. */
type Group = {cause: Found; found: Real[]; proofs: Proof[]}

const sameLine = (left: Found, right: Found): boolean =>
    left.path === right.path
    && left.line === right.line
    && normalizeLine(left.quote) === normalizeLine(right.quote)

const grouped = (found: Real[]): Group[] => {
    const groups: Group[] = []

    for (const one of found) {
        const known = groups.find(group => sameLine(group.cause, one.cause))
        if (known === undefined) groups.push({cause: one.cause, found: [one], proofs: []})
        else known.found.push(one)
    }

    return groups
}

const breaksOf = ({found}: Group): Found[] =>
    found.flatMap(({breaks}) => (breaks === undefined ? [] : [breaks]))

const placesOf = (group: Group): string[] =>
    breaksOf(group)
        .filter(place => !sameLine(place, group.cause))
        .map(placeText)

export {breaksOf, grouped, placesOf, sameLine}
export type {Group, Real, Reviewer}
