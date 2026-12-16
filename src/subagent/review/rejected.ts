import {resolve} from 'node:path'
import type {ExtensionContext} from '@earendil-works/pi-coding-agent'

import {normalizeLine} from '../answer'
import {holds, inside, locate} from './finding'
import type {Finding, Found, Proof, Source} from './finding'
import {fromRoot} from './change'
import type {Change} from './change'
import {breaksOf, sameLine} from './group'
import type {Group, Real} from './group'

enum RejectErrors {
    NoBug = 'No earlier review in this session reported a bug at ',
    NoQuote = 'This quote is not in the file: '
}

/** A reported bug, with what finds its line again after other lines moved. */
type Bug = {cause: Found; claims: Finding[]}
/** A rejected bug the checker agreed is none. It stays so while the proof is in the code. */
type Upheld = {cause: Found; breaks: Found[]; proof: Proof}
type Review = {bugs: Bug[]; upheld: Upheld[]}
type Rejection = {bug: string; file: string; quote: string}

// Kept in the tool results, so a reload or another branch of the session sees its own reviews.
const pastReviews = (ctx: ExtensionContext, toolName: string): Review[] =>
    ctx.sessionManager.getBranch().flatMap(entry => {
        if (entry.type !== 'message' || entry.message.role !== 'toolResult') return []
        if (entry.message.toolName !== toolName || entry.message.isError) return []
        return [(entry.message.details as unknown as {review: Review}).review]
    })

// An edit above moves the line, so its number does not count.
const sameCause = (left: Found, right: Found): boolean =>
    left.path === right.path
    && normalizeLine(left.quote) === normalizeLine(right.quote)
    && (right.alone || left.around === right.around)

const rejectedBugs = (
    reviews: Review[],
    rejected: Rejection[],
    {root, cwd}: {root: string; cwd: string},
    source: Source
): Promise<{bug: Bug; proof: Proof}[]> =>
    Promise.all(
        rejected.map(async ({bug: place, file, quote}) => {
            // The report names a file from the root, the author's own tools from where pi started.
            const named = (path: string): string[] => [
                inside(root, path),
                fromRoot(root, resolve(cwd, path))
            ]
            const [, path = '', line] = /^(.+?):(\d+)/.exec(place.trim()) ?? []
            const deleted = place.includes('(deleted)')
            const there = reviews
                .flatMap(({bugs}) => bugs)
                .filter(
                    ({cause}) => named(path).includes(cause.path) && cause.line === Number(line)
                )
            // A changed line and the one it replaced can share a number.
            const bug =
                there.findLast(({cause}) => (cause.deleted === true) === deleted) ?? there.at(-1)

            if (bug === undefined) throw new Error(RejectErrors.NoBug + place)

            for (const proof of named(file).map(one => ({path: one, quote})))
                if (await holds(source, proof)) return {bug, proof}
            throw new Error(RejectErrors.NoQuote + quote)
        })
    )

/** Puts each rejected bug back in front of the checker, found again this round or not. */
const withRejected = async (
    groups: Group[],
    rejected: {bug: Bug; proof: Proof}[],
    change: Change,
    source: Source
): Promise<Group[]> => {
    const all = groups.map(({cause, found, proofs}) => ({
        cause,
        found: [...found],
        proofs: [...proofs]
    }))

    for (const {bug, proof} of rejected) {
        const cause = await locate(change, source, bug.cause)
        // The line is gone, and the bug it caused with it.
        if (cause === undefined) continue

        const known = all.find(group => sameLine(group.cause, cause))
        const found = await Promise.all(
            bug.claims.map(async (claim): Promise<Real> => {
                const breaks = claim.breaks && (await locate(change, source, claim.breaks))
                return {finding: {...claim, cause, breaks: breaks ?? claim.breaks}, cause, breaks}
            })
        )

        if (known === undefined) all.push({cause, found, proofs: [proof]})
        else {
            known.found.push(...found)
            known.proofs.push(proof)
        }
    }

    return all
}

const stillUpheld = async (reviews: Review[], source: Source): Promise<Upheld[]> => {
    const all = reviews.flatMap(({upheld}) => upheld)
    const held = await Promise.all(all.map(({proof}) => holds(source, proof)))
    return all.filter((_old, index) => held[index])
}

/** The rejections on this line, and whether they cover every place the group says breaks. */
const rejectedBefore = (group: Group, upheld: Upheld[]): {proofs: Proof[]; settled: boolean} => {
    const marks = upheld.filter(({cause}) => sameCause(cause, group.cause))
    const known = marks.flatMap(({breaks}) => breaks)

    return {
        proofs: marks.map(({proof}) => proof),
        settled:
            marks.length > 0
            && breaksOf(group).every(place => known.some(one => sameCause(one, place)))
    }
}

export {pastReviews, RejectErrors, rejectedBefore, rejectedBugs, stillUpheld, withRejected}
export type {Bug, Review, Upheld}
