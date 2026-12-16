import {labelled} from '../answer'
import {none, placeText} from './finding'
import type {Finding, Place, Proof, Rule} from './finding'

// Every string the model sees here was measured as written (PLANNING_MODE.md, section 21).

// The same for all runs, with the change first in every task, so a prompt cache reads it once.
const reviewPrompt = `You review a code change. You are read-only. Read the code you need.
In <change> every line starts with its line number and |. A + line was added, a - line was deleted.`

const reviewToolText = {
    description:
        'Review a code change with blind read-only reviewers and return its bugs, each one checked '
        + 'against the code by a second reviewer. Nits, speculations and pre-existing bugs are '
        + 'listed apart. USE THIS when the user asks for a code review, or to check your own '
        + 'change before you call it done. It reads the change itself: do not run git diff or '
        + 'paste code first.',
    target: 'What to review. Default uncommitted, new files included. branch is everything since the default branch.',
    since: 'A commit. Reviews everything since it, committed or not.',
    files: 'Files or folders to review whole, with no git needed.',
    rejected: 'Bugs from an earlier review that are wrong.',
    bug: 'The bug as reported: path:line.',
    file: 'The file that holds the quote.',
    quote: 'The code that proves the bug wrong, copied exactly.'
}

const placeLayout = '<path>:<line number> | <that line, copied exactly>'
const findingLayout = `FINDING: <one sentence: what breaks, and the input or state that triggers it>
CAUSE: ${placeLayout}
BREAKS: ${placeLayout}`
const ruleLayout = `FINDING: <one sentence: what breaks the rule>
CAUSE: ${placeLayout}
RULE: <path of the rule file> | <the rule, copied exactly>`

const answerIn = (
    layout: string
): string => `Answer with this layout, once per finding, and nothing else:
${layout}
With no finding, answer with one line: ${none}`

const proof = `Report a finding only when this change causes it and you can name the input that triggers it and the code that breaks. It is not enough to speculate. No finding is a fine answer.
A line that only breaks a rule of AGENTS.md or CLAUDE.md is no bug.
CAUSE is the line of the change that causes it. BREAKS is the line where it goes wrong, in any file.`

const bugsTask = `Read the changed files in full, and the code that uses what changed.
Find bugs in this change.
${proof}
${answerIn(findingLayout)}`

const historyTask = `Read the changed files in full. <history> shows who last changed the old lines and why.
Find bugs where this change breaks what an earlier commit did on purpose.
${proof}
${answerIn(findingLayout)}`

const commentsTask = `Read the changed files in full.
Find code comments near the change that this change breaks: the comment says how the code must be or what it does, and after the change that is not so.
${proof} Here BREAKS is the comment line.
${answerIn(findingLayout)}`

const rulesTask = `The files in <rules> hold this project's rules.
Find lines of this change that break a rule written there. Report only a rule the file states.
CAUSE is the line of the change that breaks the rule.
${answerIn(ruleLayout)}`

const verdictLayout = `HOLDS: yes or no
WHY: <one or two sentences>
EVIDENCE: ${placeLayout}`

const checkerTask = `Someone claims the bug in <claim>. Try to prove the claim wrong: show that the code does not do what it says. Read the code it names and the code around it.
The claim holds only when the code shows that the bug happens. That no caller gives the input today does not prove it wrong. A broken project rule alone is no bug. Do not look for other bugs.
Answer with this layout and nothing else:
${verdictLayout}`
const rejectedLine = 'The author says the claim is wrong and gives this code as proof, in <proof>.'

const rulesText = (rules: Rule[]): string =>
    `<rules>\n${rules.map(({path, text}) => `<file path="${path}">\n${text.trim()}\n</file>`).join('\n')}\n</rules>`

const claimText = (claims: Finding[], proofs: Proof[]): string[] => [
    '<claim>',
    ...claims.flatMap(({claim, cause, breaks}) => [
        claim,
        `CAUSE: ${placeText(cause)}`,
        ...(breaks === undefined ? [] : [`BREAKS: ${placeText(breaks)}`])
    ]),
    '</claim>',
    ...proofs.map(({path, quote}) => `<proof path="${path}">\n${quote}\n</proof>`),
    ...(proofs.length === 0 ? [] : [rejectedLine])
]

type Ruling = {holds: boolean; why: string; evidence: string}

const parseVerdict = (text: string): Ruling | undefined => {
    const rows = text.split('\n').map(row => row.trim())
    const at = (label: string): number =>
        rows.findIndex(row => labelled(row, label, '') !== undefined)
    const said = labelled(rows[at('HOLDS')], 'HOLDS', '')
        ?.replace(/[*_`.]/g, '')
        .toLowerCase()
    const why = [labelled(rows[at('WHY')], 'WHY', ''), ...rows.slice(at('WHY') + 1, at('EVIDENCE'))]
        .join(' ')
        .trim()

    if (
        (said !== 'yes' && said !== 'no')
        || why === ''
        || at('WHY') === -1
        || at('EVIDENCE') < at('WHY')
    )
        return undefined

    const evidence = rows.slice(at('EVIDENCE') + 1).find(row => row !== '')
    return {
        holds: said === 'yes',
        why,
        evidence: labelled(rows[at('EVIDENCE')], 'EVIDENCE', '') || (evidence ?? '')
    }
}

const note = (text: string): string =>
    `[SYSTEM NOTE: ${text} Answer again with the same layout and nothing else.]`
const layoutNote = note('Your reply did not follow the layout, so it was not accepted.')
// A model repeats its own misspelled label until it sees the right one.
const verdictNote = note(
    `Your reply did not follow the layout, so it was not accepted. The layout is:\n${verdictLayout}\n`
)
const notThere = (place: Place | Proof): string =>
    note(
        `${'line' in place ? placeText(place) : `${place.path} | ${place.quote}`} is not in the code. `
            + 'Copy the line exactly, or drop the finding.'
    )

export {
    bugsTask,
    checkerTask,
    claimText,
    commentsTask,
    historyTask,
    layoutNote,
    notThere,
    parseVerdict,
    verdictNote,
    reviewPrompt,
    reviewToolText,
    rulesTask,
    rulesText
}
