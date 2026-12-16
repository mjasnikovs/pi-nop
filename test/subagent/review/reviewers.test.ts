import {describe, expect, test} from 'bun:test'

import {parseVerdict} from '../../../src/subagent/review/reviewers'

const yes = 'HOLDS: yes\nWHY: it does\nEVIDENCE: a.js:1 | x'
describe('parseVerdict', () => {
    test('reads the three parts, with the first line of proof', () => {
        const verdict = {holds: true, why: 'it does', evidence: 'a.js:1 | x'}
        expect(parseVerdict(yes)).toEqual(verdict)
        expect(parseVerdict(`I looked.\n\n${yes}\nEVIDENCE: b.js:1 | y`)).toEqual(verdict)
        expect(parseVerdict(yes.replace('EVIDENCE: ', 'EVIDENCE:\n\n'))).toEqual(verdict)
    })

    test('an empty proof is read as none, and a why may run over lines', () => {
        expect(parseVerdict('**HOLDS:** No.\nWHY: it\ndoes not\nEVIDENCE:')).toEqual({
            holds: false,
            why: 'it does not',
            evidence: ''
        })
    })

    test.each([
        ['no layout', 'It holds.'],
        ['a hedge', yes.replace('yes', 'yes, mostly')],
        ['no why', yes.replace('it does', '')],
        ['no why label', 'HOLDS: no\nEVIDENCE: a.js:1 | x'],
        ['no evidence label', 'HOLDS: no\nWHY: it does not'],
        ['parts out of order', 'EVIDENCE: a.js:1 | x\nHOLDS: yes\nWHY: it does']
    ])('%s is not the layout', (_name, text) => {
        expect(parseVerdict(text)).toBeUndefined()
    })
})
