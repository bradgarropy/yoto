import {
    WorkflowEntrypoint,
    type WorkflowEvent,
    type WorkflowStep,
} from "cloudflare:workers"
import {NonRetryableError} from "cloudflare:workflows"

import {getYotoSdk} from "~/lib/auth.server"
import {
    getImportSandboxId,
    type ImportWorkflowParams,
    type ImportWorkflowResult,
    YOUTUBE_CHALLENGE,
} from "~/lib/import"
import {
    CardCapacityError,
    checkCardCapacity,
    inspectVideo,
    processAudio,
    updateCard,
} from "~/lib/import.server"
import {currentAttempt, recordAttempt} from "~/lib/import-attempt.server"
import {readImportCredential} from "~/lib/import-credential.server"
import {
    failureMessages,
    failureReason,
    type ImportStage,
    shouldRetryImport,
    type StepFailure,
} from "~/lib/import-failure.server"
import {logger} from "~/lib/logger.server"
import {destroySandbox} from "~/lib/sandbox.server"
import {readSandboxBuild} from "~/lib/sandbox-build.server"
import {EVENT, telemetry} from "~/lib/telemetry.server"
import {getCanonicalYouTubeUrl, getYouTubeUrlType} from "~/lib/youtube"

const retryLimits: Record<ImportStage, number> = {
    inspect_video: 3,
    check_card_capacity: 0,
    process_audio: 3,
    update_card: 0,
}

function classifyStepFailure(error: unknown): StepFailure {
    if (error instanceof CardCapacityError)
        return {
            reason: "card_capacity_exceeded",
            existingTrackCount: error.existingTrackCount,
            incomingTrackCount: error.incomingTrackCount,
        }
    return {reason: failureReason(error instanceof Error ? error.name : "")}
}

class ImportWorkflow extends WorkflowEntrypoint<Env, ImportWorkflowParams> {
    override async run(
        event: WorkflowEvent<ImportWorkflowParams>,
        step: WorkflowStep,
    ): Promise<ImportWorkflowResult> {
        const {credential, ...cardImport} = event.payload
        const sandboxId = getImportSandboxId(cardImport)
        const progress = this.env.IMPORT_PROGRESS.getByName(cardImport.id)
        const telemetryContext = {
            importId: cardImport.id,
            cardId: cardImport.cardId,
            youtubeUrl: getCanonicalYouTubeUrl(cardImport.youtubeUrl),
            sourceType: getYouTubeUrlType(cardImport.youtubeUrl),
            splitByChapters: cardImport.splitByChapters,
        }
        const startedAt = event.timestamp.getTime()
        let stage: ImportStage = "inspect_video"

        logger.info({
            message: "import.workflow.started",
            importId: cardImport.id,
            cardId: cardImport.cardId,
            queueDurationMs: Date.now() - startedAt,
        })

        const getSdk = async () => {
            const sdkStartedAt = Date.now()
            const token = await readImportCredential(credential, this.env)
            const sdk = getYotoSdk(token)

            logger.debug({
                message: "import.sdk.created",
                importId: cardImport.id,
                cardId: cardImport.cardId,
                stage,
                durationMs: Date.now() - sdkStartedAt,
            })

            return sdk
        }
        const reportProgress = async (
            update: Parameters<typeof progress.reportProgress>[0],
        ) => {
            const progressStartedAt = Date.now()
            await progress.reportProgress(update)
            logger.debug({
                message: "import.progress.published",
                importId: cardImport.id,
                cardId: cardImport.cardId,
                phase: update.phase,
                durationMs: Date.now() - progressStartedAt,
            })
        }

        // Checkpoint once so workflow replays retain the same build attribution.
        const build = await step
            .do(
                "read sandbox build",
                {retries: {limit: 0, delay: 0}, timeout: "30 seconds"},
                () => readSandboxBuild(this.env, sandboxId),
            )
            .catch(() => null)
        const saveFinalFailure = async (failure: StepFailure) => {
            if (failure.reason === "unknown") return
            try {
                await progress.saveFailureReason(stage, failure)
            } catch {
                logger.warn({
                    message: "import.failure.save_failed",
                    importId: cardImport.id,
                    stage,
                })
            }
        }

        const trackStep =
            <T>(operation: () => Promise<T>) =>
            async ({attempt}: {attempt: number}) => {
                try {
                    return await currentAttempt.run(
                        {importId: cardImport.id, build, attempt},
                        () => recordAttempt(stage, operation),
                    )
                } catch (error) {
                    const failure = classifyStepFailure(error)
                    const retry = shouldRetryImport(failure.reason, attempt)
                    if (!retry || attempt > retryLimits[stage]) {
                        await saveFinalFailure(failure)
                    }
                    if (!retry) {
                        // Keep the default error name so Workflows stops retrying.
                        // The specific reason is saved separately above.
                        throw new NonRetryableError(
                            failureMessages[failure.reason],
                        )
                    }
                    throw error
                }
            }

        try {
            stage = "inspect_video"
            const tracks = await step.do(
                "inspect video",
                {
                    retries: {
                        limit: retryLimits.inspect_video,
                        delay: "5 seconds",
                        backoff: "exponential",
                    },
                    timeout: "5 minutes",
                },
                trackStep(() =>
                    inspectVideo(this.env, cardImport, reportProgress),
                ),
            )
            const chapterSplitUnavailable =
                cardImport.splitByChapters &&
                tracks.every(track => !track.chapters?.length)
            const sourceDurationSeconds = tracks.reduce(
                (total, track) => total + (track.duration ?? 0),
                0,
            )

            stage = "check_card_capacity"
            await step.do(
                "check card capacity",
                {
                    retries: {limit: retryLimits.check_card_capacity, delay: 0},
                    timeout: "1 minute",
                },
                trackStep(async () => {
                    const sdk = await getSdk()
                    await checkCardCapacity(sdk, cardImport, tracks)
                }),
            )

            stage = "process_audio"
            const transcodedTracks = await step.do(
                "process audio",
                {
                    retries: {
                        limit: retryLimits.process_audio,
                        delay: "10 seconds",
                        backoff: "exponential",
                    },
                    timeout: "30 minutes",
                },
                trackStep(async () => {
                    const sdk = await getSdk()
                    return processAudio(
                        sdk,
                        this.env,
                        cardImport,
                        tracks,
                        reportProgress,
                    )
                }),
            )

            stage = "update_card"
            const result = await step.do(
                "update card",
                {
                    retries: {limit: retryLimits.update_card, delay: 0},
                    timeout: "5 minutes",
                },
                trackStep(async () => {
                    const sdk = await getSdk()
                    return updateCard(
                        sdk,
                        cardImport,
                        transcodedTracks,
                        reportProgress,
                    )
                }),
            )

            const completedResult = chapterSplitUnavailable
                ? {
                      ...result,
                      description:
                          "No YouTube chapters were found, so the video was added as a single track.",
                  }
                : result

            await progress.reportComplete(completedResult)
            telemetry.info(EVENT.IMPORT.COMPLETED, {
                build,
                ...telemetryContext,
                durationMs: Date.now() - startedAt,
                sourceTrackCount: tracks.length,
                sourceDurationSeconds,
                added: completedResult.added,
                skipped: completedResult.skipped,
                chapterSplitUnavailable,
            })

            return {
                importId: cardImport.id,
                ...completedResult,
            }
        } catch (error) {
            let failure = classifyStepFailure(error)
            if (failure.reason === "unknown") {
                try {
                    failure =
                        (await progress.getFailureReason(stage)) ?? failure
                } catch {
                    logger.warn({
                        message: "import.failure.read_failed",
                        importId: cardImport.id,
                        stage,
                    })
                }
            }
            const message =
                failure.reason === "card_capacity_exceeded"
                    ? new CardCapacityError(
                          failure.existingTrackCount,
                          failure.incomingTrackCount,
                      ).message
                    : failureMessages[failure.reason]
            try {
                if (failure.reason === "youtube_sign_in_required")
                    await progress.reportError(message, YOUTUBE_CHALLENGE)
                else await progress.reportError(message)
            } catch {
                logger.warn({
                    message: "import.failure.report_failed",
                    importId: cardImport.id,
                    stage,
                })
            }
            const failureContext = {
                ...telemetryContext,
                stage,
                errorName: error instanceof Error ? error.name : "UnknownError",
                build,
                durationMs: Date.now() - startedAt,
            }

            if (failure.reason === "card_capacity_exceeded") {
                telemetry.warn(EVENT.IMPORT.FAILED, {
                    ...failureContext,
                    ...failure,
                })
            } else {
                telemetry.error(EVENT.IMPORT.FAILED, {
                    ...failureContext,
                    ...failure,
                })
            }
            throw error
        } finally {
            try {
                await step.do(
                    "cleanup sandbox",
                    {
                        retries: {
                            limit: 3,
                            delay: "5 seconds",
                            backoff: "exponential",
                        },
                        timeout: "5 minutes",
                    },
                    async () => {
                        const cleanupStartedAt = Date.now()
                        await destroySandbox(this.env, sandboxId)
                        logger.info({
                            message: "import.sandbox.destroyed",
                            importId: cardImport.id,
                            sandboxId,
                            cardId: cardImport.cardId,
                            durationMs: Date.now() - cleanupStartedAt,
                        })
                    },
                )
            } catch (error) {
                logger.warn({
                    message: "import.sandbox.destroy_failed",
                    importId: cardImport.id,
                    sandboxId,
                    cardId: cardImport.cardId,
                    error:
                        error instanceof Error ? error.message : String(error),
                })
            }
        }
    }
}

export {ImportWorkflow}
