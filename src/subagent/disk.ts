import {readFile, stat} from 'node:fs/promises'

// A pipe or a device never ends, and the wait on it would hold the slot.
const regularFile = async (path: string): Promise<void> => {
    if (!(await stat(path)).isFile()) throw new Error(path)
}

// MAGIC NUMBER: git calls a file binary when its first 8000 bytes hold a NUL.
const sniffed = 8000

/** Undefined for a file that is gone, not regular, not readable or binary. */
const textOf = async (path: string, signal?: AbortSignal): Promise<string | undefined> => {
    try {
        await regularFile(path)
        const bytes = await readFile(path, {signal})
        return bytes.subarray(0, sniffed).includes(0) ? undefined : bytes.toString('utf8')
    } catch {
        return undefined
    }
}

export {regularFile, textOf}
