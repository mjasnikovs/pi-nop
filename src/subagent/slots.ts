import {AsyncLocalStorage} from 'node:async_hooks'

type Slots = {
    setCap: (limit: number) => void
    run: <T>(fn: () => Promise<T>, onWait: () => void) => Promise<T>
}

/** A run that holds a slot, and how many runs it started are in flight. */
type Holder = {lent: number}

const createSlots = (): Slots => {
    let cap = Number.POSITIVE_INFINITY
    let active = 0
    const queue: Array<() => void> = []
    const holder = new AsyncLocalStorage<Holder>()

    const drain = (): void => {
        while (active < cap) {
            const start = queue.shift()
            if (start === undefined) return
            active += 1
            start()
        }
    }

    const release = (): void => {
        active -= 1
        drain()
    }

    // A holder lends its slot to the runs it waits on, or at cap 1 they never start.
    const lend = (parent: Holder): void => {
        parent.lent += 1
        if (parent.lent === 1) release()
    }

    const reclaim = (parent: Holder): Promise<void> => {
        parent.lent -= 1
        if (parent.lent > 0) return Promise.resolve()
        return new Promise(resumed => {
            queue.unshift(resumed)
            drain()
        })
    }

    return {
        setCap: limit => {
            cap = limit
            drain()
        },
        run: <T>(fn: () => Promise<T>, onWait: () => void): Promise<T> => {
            const parent = holder.getStore()
            let started = false

            const own = new Promise<T>((resolve, reject) => {
                const start = (): void => {
                    started = true
                    void holder.run({lent: 0}, fn).then(resolve, reject).finally(release)
                }

                if (parent === undefined) queue.push(start)
                else {
                    queue.unshift(start)
                    lend(parent)
                }

                drain()
                if (!started) onWait()
            })
            return parent === undefined ? own : own.finally(() => reclaim(parent))
        }
    }
}

// One gate for every subagent run, so a local model server sees at most `cap` runs at once.
const slots = createSlots()

export {createSlots, slots}
