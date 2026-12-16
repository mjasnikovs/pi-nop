import type {SubagentDetails, SubagentUpdate} from '../progress'

type Stages = {
    /** Shows `<what>: 0/<of>` and returns what counts one more as done. */
    count: (what: string, of: number) => () => void
    watch: () => SubagentUpdate
    /** Every run's turns and restarts added up. Undefined before the first turn ends. */
    total: () => SubagentDetails | undefined
}

/** The many runs of a review, shown in the one row a tool has. */
const stagesOf = (onUpdate: SubagentUpdate): Stages => {
    const runs = new Map<number, SubagentDetails>()
    let started = 0
    let last: SubagentDetails | undefined
    let stage = ''

    const total = (): SubagentDetails | undefined => {
        if (last === undefined) return undefined

        const sum = (of: (run: SubagentDetails) => number): number =>
            [...runs.values()].reduce((added, run) => added + of(run), 0)
        return {
            ...last,
            assistantMessages: sum(run => run.assistantMessages),
            restarts: sum(run => run.restarts),
            lastAssistantText: stage
        }
    }

    const show = (): void => {
        const details = total()
        if (details !== undefined) onUpdate?.({type: 'turn', text: stage, details})
    }

    return {
        total,
        count: (what, of) => {
            let done = 0

            const set = (): void => {
                stage = `${what}: ${String(done)}/${String(of)}`
                show()
            }
            set()
            return () => {
                done += 1
                set()
            }
        },
        watch: () => {
            const run = started
            started += 1
            return event => {
                if (event.type !== 'turn') return
                last = event.details
                runs.set(run, event.details)
                show()
            }
        }
    }
}

export {stagesOf}
export type {Stages}
