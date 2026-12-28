import {NonRetryableError} from "cloudflare:workflows"
import {beforeEach, describe, expect, it, vi} from "vitest"

import type {ImportWorkflowParams} from "~/lib/import"
import {ImportFailure} from "~/lib/import-failure.server"
import {EVENT} from "~/lib/telemetry.server"
import {YouTubeChallengeError} from "~/lib/youtube.server"
import {createMockEnv} from "~/tests/mocks"

const build = {
    buildId: "c9855761-4458-40ab-89fd-3dd71cc6c938",
    ytDlpVersion: "2026.12.14",
    denoVersion: "2.9.9",
    ffmpegVersion: "N-123",
    sandboxVersion: "0.10.3-python",
}
const mockReadBuild = vi.fn()
vi.mock("~/lib/sandbox-build.server", () => ({
    readSandboxBuild: () => mockReadBuild(),
}))
const mockDestroySandbox = vi.fn()
const mockCheckCardCapacity = vi.fn()
const mockSaveFailureReason = vi.fn()
const mockGetFailureReason = vi.fn()
const mockGetProgress = vi.fn()
const mockGetYotoSdk = vi.fn()
const mockInspectVideo = vi.fn()
const mockProcessAudio = vi.fn()
const mockReadImportCredential = vi.fn()
const mockReportComplete = vi.fn()
const mockReportError = vi.fn()
const mockReportProgress = vi.fn()
const mockUpdateCard = vi.fn()

const {MockCardCapacityError} = vi.hoisted(() => ({
    MockCardCapacityError: class extends Error {
        override readonly name = "CardCapacityError"

        constructor(
            readonly existingTrackCount: number,
            readonly incomingTrackCount: number,
        ) {
            super(
                `This import would exceed Yoto's 100-track card limit. This card has ${existingTrackCount} tracks and the import contains ${incomingTrackCount} track.`,
            )
        }
    },
}))

vi.mock("cloudflare:workers", () => ({
    WorkflowEntrypoint: class {},
}))

vi.mock("cloudflare:workflows", () => ({
    NonRetryableError: class extends Error {
        constructor(message: string, name = "NonRetryableError") {
            super(message)
            this.name = name
        }
    },
}))

vi.mock("~/lib/auth.server", () => ({
    getYotoSdk: (...args: unknown[]) => mockGetYotoSdk(...args),
}))

vi.mock("~/lib/import-credential.server", () => ({
    readImportCredential: (...args: unknown[]) =>
        mockReadImportCredential(...args),
}))

vi.mock("~/lib/import.server", () => ({
    CardCapacityError: MockCardCapacityError,
    checkCardCapacity: (...args: unknown[]) => mockCheckCardCapacity(...args),
    inspectVideo: (...args: unknown[]) => mockInspectVideo(...args),
    processAudio: (...args: unknown[]) => mockProcessAudio(...args),
    updateCard: (...args: unknown[]) => mockUpdateCard(...args),
}))

vi.mock("~/lib/sandbox.server", () => ({
    destroySandbox: (...args: unknown[]) => mockDestroySandbox(...args),
}))

import {ImportWorkflow} from "./import-workflow"

const cardImport: ImportWorkflowParams = {
    id: "import-1",
    cardId: "card-1",
    youtubeUrl: "https://www.youtube.com/watch?v=video-1",
    splitByChapters: false,
    credential: "encrypted-token",
}
const inspectedTracks = [
    {
        id: "video-1",
        title: "Test Video",
        url: cardImport.youtubeUrl,
        duration: 180,
    },
]
const transcodedTracks = [
    {
        index: 0,
        track: inspectedTracks[0],
        audio: {key: "transcoded-sha", duration: 180, fileSize: 100000},
    },
]
const importResult = {
    status: "success" as const,
    message: "Added 1 track",
    added: 1,
    skipped: 0,
}

const createEvent = (overrides: Partial<ImportWorkflowParams> = {}) =>
    ({
        payload: {...cardImport, ...overrides},
        timestamp: new Date(),
    }) as Parameters<ImportWorkflow["run"]>[0]

const createWorkflow = () =>
    ({
        env: createMockEnv({
            IMPORT_PROGRESS: {
                getByName: mockGetProgress,
            } as unknown as Env["IMPORT_PROGRESS"],
        }),
    }) as unknown as ImportWorkflow

const createStep = () =>
    ({
        do: vi.fn((_name, _config, callback) => callback({attempt: 1})),
    }) as unknown as Parameters<ImportWorkflow["run"]>[1]

const createRetryingStep = () => {
    const step = createStep()
    vi.mocked(step.do).mockImplementation(async (_name, config, callback) => {
        const attempts = 1 + (config.retries?.limit ?? 0)
        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                return await callback({attempt})
            } catch (error) {
                // Workflows checks the error signal across the step boundary.
                if (
                    (error instanceof Error &&
                        (error.name === "NonRetryableError" ||
                            error.message.startsWith("NonRetryableError"))) ||
                    attempt === attempts
                )
                    throw error
            }
        }
    })
    return step
}

describe("ImportWorkflow", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockReadBuild.mockResolvedValue(build)
        vi.spyOn(console, "debug").mockImplementation(() => {})
        vi.spyOn(console, "info").mockImplementation(() => {})
        vi.spyOn(console, "warn").mockImplementation(() => {})
        vi.spyOn(console, "error").mockImplementation(() => {})

        mockDestroySandbox.mockResolvedValue(undefined)
        mockCheckCardCapacity.mockResolvedValue(undefined)
        mockSaveFailureReason.mockResolvedValue(undefined)
        mockGetFailureReason.mockImplementation(
            async () => mockSaveFailureReason.mock.calls.at(-1)?.[1] ?? null,
        )
        mockGetProgress.mockReturnValue({
            saveFailureReason: mockSaveFailureReason,
            getFailureReason: mockGetFailureReason,
            reportComplete: mockReportComplete,
            reportError: mockReportError,
            reportProgress: mockReportProgress,
        })
        mockGetYotoSdk.mockReturnValue({content: {}, media: {}})
        mockInspectVideo.mockResolvedValue(inspectedTracks)
        mockProcessAudio.mockResolvedValue(transcodedTracks)
        mockReadImportCredential.mockResolvedValue("access-token")
        mockUpdateCard.mockResolvedValue(importResult)
    })

    it.each(["inspect_video", "process_audio"] as const)(
        "stops repeated challenges in %s after one retry and cleans up",
        async stage => {
            const operation =
                stage === "inspect_video" ? mockInspectVideo : mockProcessAudio
            operation.mockRejectedValue(new YouTubeChallengeError())
            await expect(
                ImportWorkflow.prototype.run.call(
                    createWorkflow(),
                    createEvent(),
                    createRetryingStep(),
                ),
            ).rejects.toBeInstanceOf(NonRetryableError)
            expect(operation).toHaveBeenCalledTimes(2)
            expect(mockSaveFailureReason).toHaveBeenCalledExactlyOnceWith(
                stage,
                {
                    reason: "youtube_sign_in_required",
                },
            )
            expect(mockReportError).toHaveBeenCalledWith(
                expect.any(String),
                "YouTubeChallengeError",
            )
            expect(mockUpdateCard).not.toHaveBeenCalled()
            expect(mockDestroySandbox).toHaveBeenCalledOnce()
        },
    )

    it.each([
        "youtube_invalid_url",
        "youtube_video_unavailable",
        "youtube_format_unavailable",
        "audio_duration_exceeded",
        "audio_size_exceeded",
    ] as const)("does not retry permanent failure %s", async reason => {
        mockProcessAudio.mockRejectedValue(new ImportFailure(reason))
        await expect(
            ImportWorkflow.prototype.run.call(
                createWorkflow(),
                createEvent(),
                createRetryingStep(),
            ),
        ).rejects.toBeInstanceOf(NonRetryableError)
        expect(mockProcessAudio).toHaveBeenCalledOnce()
        expect(mockSaveFailureReason).toHaveBeenCalledExactlyOnceWith(
            "process_audio",
            {reason},
        )
        expect(mockUpdateCard).not.toHaveBeenCalled()
        expect(mockDestroySandbox).toHaveBeenCalledOnce()
    })

    it("allows a delayed challenge retry to complete", async () => {
        mockInspectVideo.mockRejectedValueOnce(new YouTubeChallengeError())
        const step = createRetryingStep()
        await expect(
            ImportWorkflow.prototype.run.call(
                createWorkflow(),
                createEvent(),
                step,
            ),
        ).resolves.toEqual({importId: cardImport.id, ...importResult})
        expect(mockInspectVideo).toHaveBeenCalledTimes(2)
        expect(mockSaveFailureReason).not.toHaveBeenCalled()
        expect(step.do).toHaveBeenCalledWith(
            "inspect video",
            expect.objectContaining({
                retries: {limit: 3, delay: "5 seconds", backoff: "exponential"},
            }),
            expect.any(Function),
        )
    })

    it.each(["sandbox_failed", "yoto_upload_failed", "unknown"] as const)(
        "keeps all retries for %s failures",
        async reason => {
            mockProcessAudio.mockRejectedValue(new ImportFailure(reason))
            await expect(
                ImportWorkflow.prototype.run.call(
                    createWorkflow(),
                    createEvent(),
                    createRetryingStep(),
                ),
            ).rejects.toBeInstanceOf(ImportFailure)
            expect(mockProcessAudio).toHaveBeenCalledTimes(4)
            expect(mockDestroySandbox).toHaveBeenCalledOnce()
        },
    )

    it("records failed and recovered workflow attempts separately without diagnostics", async () => {
        const step = createStep()
        const challenge = new YouTubeChallengeError()
        mockInspectVideo.mockRejectedValueOnce(challenge)
        vi.mocked(step.do)
            .mockImplementationOnce((_n, _c, callback) =>
                callback({attempt: 1}),
            )
            .mockImplementationOnce(async (_n, _c, callback) => {
                await expect(callback({attempt: 1})).rejects.toBe(challenge)
                return callback({attempt: 2})
            })
        await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent(),
            step,
        )
        const fields = {
            event: EVENT.IMPORT.ATTEMPT,
            importId: cardImport.id,
            stage: "inspect_video",
            build,
            durationMs: expect.any(Number),
        }
        expect(console.warn).toHaveBeenCalledWith({
            ...fields,
            attempt: 1,
            level: "warn",
            outcome: "failure",
            reason: "youtube_sign_in_required",
        })
        expect(console.info).toHaveBeenCalledWith({
            ...fields,
            attempt: 2,
            level: "info",
            outcome: "success",
        })
        expect(mockSaveFailureReason).not.toHaveBeenCalled()
        expect(mockReportComplete).toHaveBeenCalledOnce()
        expect(mockReportError).not.toHaveBeenCalled()
    })

    it.each(["inspect_video", "process_audio"] as const)(
        "recovers a serialized %s failure after all retries",
        async stage => {
            const original = new YouTubeChallengeError()
            const serialized = new Error("opaque workflow error")
            const operation =
                stage === "inspect_video" ? mockInspectVideo : mockProcessAudio
            operation.mockRejectedValue(original)
            const step = createStep()
            vi.mocked(step.do).mockImplementation(
                async (name, config, callback) => {
                    if (name !== stage.replace("_", " "))
                        return callback({attempt: 1})
                    for (let attempt = 1; attempt <= 2; attempt++) {
                        await expect(callback({attempt})).rejects.toMatchObject(
                            {
                                name:
                                    attempt === 1
                                        ? original.name
                                        : "NonRetryableError",
                            },
                        )
                        expect(mockSaveFailureReason).toHaveBeenCalledTimes(
                            attempt === 2 ? 1 : 0,
                        )
                    }
                    throw serialized
                },
            )
            mockGetFailureReason.mockImplementation(
                async () => mockSaveFailureReason.mock.calls[0]?.[1],
            )
            await expect(
                ImportWorkflow.prototype.run.call(
                    createWorkflow(),
                    createEvent(),
                    step,
                ),
            ).rejects.toBe(serialized)
            expect(operation).toHaveBeenCalledTimes(2)
            expect(mockSaveFailureReason).toHaveBeenCalledExactlyOnceWith(
                stage,
                {reason: "youtube_sign_in_required"},
            )
            expect(mockGetFailureReason).toHaveBeenCalledWith(stage)
            expect(mockReportError).toHaveBeenCalledWith(
                original.message,
                original.name,
            )
            expect(console.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    event: EVENT.IMPORT.FAILED,
                    reason: "youtube_sign_in_required",
                    stage,
                }),
            )
            expect(mockReportComplete).not.toHaveBeenCalled()
        },
    )

    it("keeps the workflow failure when persistence and progress reporting fail", async () => {
        const original = new YouTubeChallengeError()
        mockInspectVideo.mockRejectedValueOnce(original)
        mockSaveFailureReason.mockRejectedValueOnce(new Error("write failed"))
        mockGetFailureReason.mockRejectedValueOnce(new Error("read failed"))
        mockReportError.mockRejectedValueOnce(new Error("report failed"))
        const step = createStep()
        const serialized = new Error("opaque")
        vi.mocked(step.do).mockImplementation(
            async (name, _config, callback) => {
                if (name !== "inspect video") return callback({attempt: 1})
                await expect(callback({attempt: 2})).rejects.toMatchObject({
                    name: "NonRetryableError",
                })
                throw serialized
            },
        )
        await expect(
            ImportWorkflow.prototype.run.call(
                createWorkflow(),
                createEvent(),
                step,
            ),
        ).rejects.toBe(serialized)
        expect(console.error).toHaveBeenCalledWith(
            expect.objectContaining({
                event: EVENT.IMPORT.FAILED,
                reason: "unknown",
            }),
        )
        expect(mockDestroySandbox).toHaveBeenCalledOnce()
    })

    it("runs and checkpoints each import phase", async () => {
        const step = createStep()

        const result = await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent(),
            step,
        )

        expect(step.do).toHaveBeenNthCalledWith(
            2,
            "inspect video",
            {
                retries: {
                    limit: 3,
                    delay: "5 seconds",
                    backoff: "exponential",
                },
                timeout: "5 minutes",
            },
            expect.any(Function),
        )
        expect(step.do).toHaveBeenNthCalledWith(
            3,
            "check card capacity",
            {
                retries: {limit: 0, delay: 0},
                timeout: "1 minute",
            },
            expect.any(Function),
        )
        expect(step.do).toHaveBeenNthCalledWith(
            4,
            "process audio",
            {
                retries: {
                    limit: 3,
                    delay: "10 seconds",
                    backoff: "exponential",
                },
                timeout: "30 minutes",
            },
            expect.any(Function),
        )
        expect(step.do).toHaveBeenNthCalledWith(
            5,
            "update card",
            {
                retries: {limit: 0, delay: 0},
                timeout: "5 minutes",
            },
            expect.any(Function),
        )
        expect(step.do).toHaveBeenNthCalledWith(
            6,
            "cleanup sandbox",
            {
                retries: {
                    limit: 3,
                    delay: "5 seconds",
                    backoff: "exponential",
                },
                timeout: "5 minutes",
            },
            expect.any(Function),
        )
        expect(mockInspectVideo).toHaveBeenCalledWith(
            expect.any(Object),
            {
                id: cardImport.id,
                cardId: cardImport.cardId,
                youtubeUrl: cardImport.youtubeUrl,
                splitByChapters: cardImport.splitByChapters,
            },
            expect.any(Function),
        )
        expect(mockProcessAudio).toHaveBeenCalledWith(
            expect.any(Object),
            expect.any(Object),
            expect.objectContaining({
                id: cardImport.id,
                cardId: cardImport.cardId,
            }),
            inspectedTracks,
            expect.any(Function),
        )
        expect(mockCheckCardCapacity).toHaveBeenCalledWith(
            expect.any(Object),
            expect.objectContaining({
                id: cardImport.id,
                cardId: cardImport.cardId,
            }),
            inspectedTracks,
        )
        expect(mockUpdateCard).toHaveBeenCalledWith(
            expect.any(Object),
            expect.objectContaining({
                id: cardImport.id,
                cardId: cardImport.cardId,
            }),
            transcodedTracks,
            expect.any(Function),
        )
        expect(mockReadImportCredential).toHaveBeenCalledTimes(3)
        expect(mockReportComplete).toHaveBeenCalledWith(importResult)
        expect(mockReportError).not.toHaveBeenCalled()
        expect(console.info).toHaveBeenCalledWith(
            expect.objectContaining({
                importId: cardImport.id,
                cardId: cardImport.cardId,
                youtubeUrl: cardImport.youtubeUrl,
                sourceType: "video",
                splitByChapters: false,
                durationMs: expect.any(Number),
                sourceTrackCount: 1,
                sourceDurationSeconds: 180,
                added: 1,
                skipped: 0,
                chapterSplitUnavailable: false,
                event: EVENT.IMPORT.COMPLETED,
                build,
                level: "info",
            }),
        )
        expect(mockDestroySandbox).toHaveBeenCalledWith(
            expect.any(Object),
            `import-${cardImport.id}`,
        )
        expect(result).toEqual({importId: cardImport.id, ...importResult})
    })

    it("describes the fallback when chapter splitting is requested without chapter markers", async () => {
        const result = await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent({splitByChapters: true}),
            createStep(),
        )
        const description =
            "No YouTube chapters were found, so the video was added as a single track."

        expect(mockReportComplete).toHaveBeenCalledWith({
            ...importResult,
            description,
        })
        expect(result).toEqual({
            importId: cardImport.id,
            ...importResult,
            description,
        })
    })

    it("does not describe a fallback when chapter markers are available", async () => {
        mockInspectVideo.mockResolvedValue([
            {
                ...inspectedTracks[0],
                chapters: [{title: "Chapter One", startTime: 0, endTime: 180}],
            },
        ])

        const result = await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent({splitByChapters: true}),
            createStep(),
        )

        expect(mockReportComplete).toHaveBeenCalledWith(importResult)
        expect(result).toEqual({importId: cardImport.id, ...importResult})
    })

    it.each(["inspect", "download"])(
        "reports a %s challenge when the workflow exhausts its attempts",
        async phase => {
            const failure = new YouTubeChallengeError()
            const operation =
                phase === "inspect" ? mockInspectVideo : mockProcessAudio
            operation.mockRejectedValueOnce(failure)
            const step = createStep()
            await expect(
                ImportWorkflow.prototype.run.call(
                    createWorkflow(),
                    createEvent(),
                    step,
                ),
            ).rejects.toBe(failure)
            expect(console.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    event: EVENT.IMPORT.FAILED,
                    reason: "youtube_sign_in_required",
                    build,
                }),
            )
            expect(operation).toHaveBeenCalledOnce()
            expect(mockReportError).toHaveBeenCalledWith(
                failure.message,
                failure.name,
            )
            expect(mockUpdateCard).not.toHaveBeenCalled()
            expect(mockDestroySandbox).toHaveBeenCalledOnce()
        },
    )

    it("still completes if the build lookup times out", async () => {
        mockReadBuild.mockRejectedValueOnce(new Error("timeout"))
        await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent(),
            createStep(),
        )
        expect(console.info).toHaveBeenCalledWith(
            expect.objectContaining({
                event: EVENT.IMPORT.COMPLETED,
                build: null,
            }),
        )
    })

    it("reports a terminal error after a phase exhausts its retries", async () => {
        mockInspectVideo.mockRejectedValue(new Error("Containers unavailable"))
        const step = createStep()

        await expect(
            ImportWorkflow.prototype.run.call(
                createWorkflow(),
                createEvent(),
                step,
            ),
        ).rejects.toThrow("Containers unavailable")

        expect(mockProcessAudio).not.toHaveBeenCalled()
        expect(mockReportError).toHaveBeenCalledWith(
            "The import failed. Please try again later.",
        )
        expect(console.error).toHaveBeenCalledWith(
            expect.objectContaining({
                importId: cardImport.id,
                cardId: cardImport.cardId,
                youtubeUrl: cardImport.youtubeUrl,
                sourceType: "video",
                splitByChapters: false,
                stage: "inspect_video",
                reason: "unknown",
                errorName: "Error",
                build,
                durationMs: expect.any(Number),
                event: EVENT.IMPORT.FAILED,
                level: "error",
            }),
        )
        expect(mockDestroySandbox).toHaveBeenCalledWith(
            expect.any(Object),
            `import-${cardImport.id}`,
        )
    })

    it("stops before processing audio when the card is full", async () => {
        const capacityError = new MockCardCapacityError(100, 1)
        mockCheckCardCapacity.mockRejectedValue(capacityError)

        await expect(
            ImportWorkflow.prototype.run.call(
                createWorkflow(),
                createEvent(),
                createStep(),
            ),
        ).rejects.toThrow("100-track card limit")

        expect(mockProcessAudio).not.toHaveBeenCalled()
        expect(mockUpdateCard).not.toHaveBeenCalled()
        expect(mockReportError).toHaveBeenCalledWith(
            "This import would exceed Yoto's 100-track card limit. This card has 100 tracks and the import contains 1 track.",
        )
        expect(mockDestroySandbox).toHaveBeenCalled()
        expect(console.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                event: EVENT.IMPORT.FAILED,
                level: "warn",
                stage: "check_card_capacity",
                reason: "card_capacity_exceeded",
                errorName: "NonRetryableError",
                existingTrackCount: 100,
                incomingTrackCount: 1,
            }),
        )
    })

    it("does not turn successful imports into failures when cleanup fails", async () => {
        mockDestroySandbox.mockRejectedValue(new Error("Cleanup failed"))

        const result = await ImportWorkflow.prototype.run.call(
            createWorkflow(),
            createEvent(),
            createStep(),
        )

        expect(result).toEqual({importId: cardImport.id, ...importResult})
        expect(console.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "import.sandbox.destroy_failed",
                error: "Cleanup failed",
                level: "warn",
            }),
        )
    })
})
