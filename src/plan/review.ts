import {unmarked} from '../subagent/answer'
import {reviewName} from '../subagent/review/review'
import {workName} from '../subagent/work'

const reviewLabel = 'REVIEW:'
const scope = '<what changed>'

// Measured as written (PLANNING_MODE.md, section 21).
const reviewRules = `When the steps are done, call ${reviewName} with ${scope}.
For each bug it reports, also one in an edit that was there before you, write a test, run it to see it fail, then fix the bug and run the VERIFY commands. Then call ${reviewName} again, until it reports no bugs.
Do not fix a bug that is wrong. Put it in rejected on the next call, with the code that proves it wrong.
List nits, speculations and pre-existing bugs for the user at the end, and do not fix them.`

/** The plan text as the user edits it, split at the review part. '' is a deleted one. */
const splitReview = (text: string): {plan: string; review: string} => {
    const rows = text.split('\n')
    const at = rows.findIndex(row => unmarked(row) === reviewLabel)

    if (at === -1) return {plan: text, review: ''}
    return {
        plan: rows.slice(0, at).join('\n'),
        review: rows
            .slice(at + 1)
            .join('\n')
            .trim()
    }
}

const reviewText = (review: string): string => (review === '' ? '' : `${reviewLabel}\n${review}`)

/** The review part for the main agent, with what it reviews filled in. */
const handedReview = (review: string, start: string | undefined): string =>
    reviewText(
        review.replaceAll(
            scope,
            start === undefined ? `files, every file you or ${workName} changed` : `since ${start}`
        )
    )

export {handedReview, reviewRules, reviewText, splitReview}
