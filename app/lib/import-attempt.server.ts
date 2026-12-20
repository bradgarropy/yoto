import {AsyncLocalStorage} from "node:async_hooks"

import {failureReason} from "./import-failure.server"
import type {SandboxBuild} from "./sandbox-build.server"
import {EVENT, telemetry} from "./telemetry.server"

type AttemptContext = {
    importId: string
    build: SandboxBuild | null
    attempt: number
}
export type AttemptStage =
    | "inspect_video"
    | "check_card_capacity"
    | "process_audio"
    | "update_card"
    | "download"
    | "upload"

// Carry the workflow retry number through parallel playlist operations.
export const currentAttempt = new AsyncLocalStorage<AttemptContext>()

export async function recordAttempt<T>(
    stage: AttemptStage,
    operation: () => Promise<T>,
    itemIndex?: number,
): Promise<T> {
    const context = currentAttempt.getStore()
    if (!context) return operation()
    const started = Date.now()
    const fields = {
        ...context,
        stage,
        ...(itemIndex === undefined ? {} : {itemIndex}),
    }
    try {
        const result = await operation()
        telemetry.info(EVENT.IMPORT.ATTEMPT, {
            ...fields,
            outcome: "success",
            durationMs: Date.now() - started,
        })
        return result
    } catch (error) {
        const name = error instanceof Error ? error.name : ""
        const reason =
            name === "CardCapacityError"
                ? "card_capacity_exceeded"
                : stage === "upload"
                  ? "yoto_upload_failed"
                  : failureReason(name)
        telemetry.warn(EVENT.IMPORT.ATTEMPT, {
            ...fields,
            outcome: "failure",
            reason,
            durationMs: Date.now() - started,
        })
        throw error
    }
}
