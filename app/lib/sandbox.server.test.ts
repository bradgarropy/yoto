import {execFile} from "node:child_process"

import {beforeEach, describe, expect, it, vi} from "vitest"

import {createMockEnv} from "~/tests/mocks"

import {currentAttempt} from "./import-attempt.server"
import {readSandboxBuild} from "./sandbox-build.server"

const mockExec = vi.fn()
const mockDestroy = vi.fn()
const mockLoggerInfo = vi.fn()
const mockGetSandbox = vi.fn<
    (
        binding: unknown,
        id: string,
    ) => {
        destroy: typeof mockDestroy
        exec: typeof mockExec
    }
>(() => ({
    destroy: mockDestroy,
    exec: mockExec,
}))

vi.mock("@cloudflare/sandbox", () => ({
    getSandbox: (...args: [unknown, string]) => mockGetSandbox(...args),
}))

vi.mock("./logger.server", () => ({
    logger: {
        info: (...args: unknown[]) => mockLoggerInfo(...args),
    },
}))

import {
    destroySandbox,
    downloadVideo,
    getPlaylistInfo,
    prepareAudio,
    prepareTrack,
    prepareTracks,
    removeTrack,
    splitAudio,
    type Track,
    uploadTrack,
} from "./sandbox.server"

const mockEnv = createMockEnv()
const sandboxId = "import-test-job"

const sourceTrack = {
    id: "video-1",
    title: "Test Track",
    url: "https://www.youtube.com/watch?v=video-1",
}

const downloadedAudio = {
    path: "/tmp/video-1.m4a",
    filename: "video-1.m4a",
    contentType: "audio/mp4",
}

const track: Track = {
    ...downloadedAudio,
    sha256: "a".repeat(64),
    byteLength: 123456,
}

const successfulCommand = (stdout = "") => ({
    success: true,
    stdout,
    stderr: "",
})

function executeShell(command: string): Promise<{
    success: boolean
    stdout: string
    stderr: string
}> {
    return new Promise(resolve => {
        execFile("/bin/sh", ["-c", command], (error, stdout, stderr) => {
            resolve({
                success: !error,
                stdout,
                stderr,
            })
        })
    })
}

const preparedAudioRow = ({
    index = 0,
    size = "123456",
    duration = "180.5",
    hash = "a".repeat(64),
}: {
    index?: number
    size?: string
    duration?: string
    hash?: string
} = {}) => `${index}\t${size}\t${duration}\t${hash}\n`

beforeEach(() => {
    vi.clearAllMocks()
})

describe("sandbox build", () => {
    it("keeps only known metadata", async () => {
        const build = {
            buildId: "c9855761-4458-40ab-89fd-3dd71cc6c938",
            ytDlpVersion: "2026.12.14",
            denoVersion: "2.9.9",
            ffmpegVersion: "N-123",
            sandboxVersion: "0.10.3-python",
        }
        mockExec.mockResolvedValueOnce(
            successfulCommand(JSON.stringify({...build, secret: "redact"})),
        )
        expect(await readSandboxBuild(mockEnv, sandboxId)).toEqual(build)
    })
    it("tolerates absent and malformed manifests", async () => {
        mockExec
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(successfulCommand("{}"))
        expect(await readSandboxBuild(mockEnv, sandboxId)).toBeNull()
        expect(await readSandboxBuild(mockEnv, sandboxId)).toBeNull()
    })
})
describe("extractor failures", () => {
    it.each([
        ["Requested format is not available", "youtube_format_unavailable"],
        ["Private video", "youtube_video_unavailable"],
    ])("classifies %s", async (stderr, name) => {
        mockExec.mockResolvedValueOnce({success: false, stderr})
        await expect(
            getPlaylistInfo(mockEnv, sandboxId, sourceTrack.url),
        ).rejects.toMatchObject({name})
    })
    it("distinguishes sandbox transport failures", async () => {
        mockExec.mockRejectedValueOnce(new Error("offline"))
        await expect(
            getPlaylistInfo(mockEnv, sandboxId, sourceTrack.url),
        ).rejects.toMatchObject({name: "sandbox_failed"})
    })

    it.each([sourceTrack.url, "https://www.youtube.com/playlist?list=abc"])(
        "recognizes challenges inspecting %s",
        async url => {
            mockExec.mockResolvedValueOnce({
                success: false,
                stderr: "ERROR: Sign in to confirm you’re not a bot. --cookies secret",
            })
            await expect(
                getPlaylistInfo(mockEnv, sandboxId, url),
            ).rejects.toMatchObject({
                name: "YouTubeChallengeError",
                message: expect.not.stringContaining("secret"),
            })
        },
    )

    it("preserves the challenge even if partial download cleanup fails", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockRejectedValueOnce(
                new Error(
                    "Sign in to confirm you're not a bot. --cookies secret",
                ),
            )
            .mockRejectedValueOnce(new Error("cleanup failed"))
        await expect(
            downloadVideo(mockEnv, sandboxId, sourceTrack),
        ).rejects.toMatchObject({
            name: "YouTubeChallengeError",
            message: expect.not.stringContaining("secret"),
        })
        expect(mockExec).toHaveBeenCalledTimes(3)
    })

    it("keeps other sign-in errors distinct and private", async () => {
        mockExec.mockResolvedValueOnce({
            success: false,
            stderr: "Sign in to confirm your age. --cookies secret",
        })
        await expect(
            getPlaylistInfo(mockEnv, sandboxId, sourceTrack.url),
        ).rejects.toEqual(new Error("Failed to get video info"))
    })
})

describe("downloadVideo", () => {
    it("downloads audio into the sandbox", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())

        const result = await currentAttempt.run(
            {importId: "test", attempt: 2, build: null},
            () =>
                downloadVideo(
                    mockEnv,
                    sandboxId,
                    sourceTrack,
                    sourceTrack.id,
                    3,
                ),
        )
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
                event: "import.attempt",
                stage: "download",
                itemIndex: 3,
                attempt: 2,
                outcome: "success",
            }),
        )

        expect(result).toEqual({
            path: "/tmp/video-1.m4a",
            filename: "video-1.m4a",
            contentType: "audio/mp4",
        })
        expect(mockExec).toHaveBeenNthCalledWith(
            1,
            "rm -f '/tmp/video-1.m4a' '/tmp/video-1.m4a'.part",
        )
        expect(mockExec).toHaveBeenNthCalledWith(
            2,
            expect.stringContaining(
                "yt-dlp --no-check-certificates --format 'bestaudio[ext=m4a]'",
            ),
        )
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "youtube.audio.download.completed",
                durationMs: expect.any(Number),
            }),
        )
    })

    it("removes a partial download when it fails", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce({
                success: false,
                stdout: "",
                stderr: "download failed",
            })
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            downloadVideo(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow("Failed to download audio from YouTube")
        expect(mockExec).toHaveBeenLastCalledWith(
            "rm -f '/tmp/video-1.m4a' '/tmp/video-1.m4a'.part",
        )
    })
})

describe("splitAudio", () => {
    const chapterTracks = [
        {
            id: "video-1-01",
            sourceId: sourceTrack.id,
            title: "Chapter One",
            url: sourceTrack.url,
            duration: 60,
            startTime: 0,
            endTime: 60,
        },
        {
            id: "video-1-02",
            sourceId: sourceTrack.id,
            title: "Chapter Two",
            url: sourceTrack.url,
            duration: 120,
            startTime: 60,
            endTime: 180,
        },
    ]

    it("splits downloaded audio in track order", async () => {
        mockExec.mockResolvedValue(successfulCommand())

        const result = await splitAudio(
            mockEnv,
            sandboxId,
            downloadedAudio,
            chapterTracks,
        )

        expect(result).toEqual([
            {
                path: "/tmp/video-1-01.m4a",
                filename: "video-1-01.m4a",
                contentType: "audio/mp4",
            },
            {
                path: "/tmp/video-1-02.m4a",
                filename: "video-1-02.m4a",
                contentType: "audio/mp4",
            },
        ])
        expect(mockExec).toHaveBeenCalledTimes(1)
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringMatching(
                /rm -f '\/tmp\/video-1-01\.m4a' '\/tmp\/video-1-02\.m4a'.+ffmpeg.+-ss 0.+video-1-01\.m4a.+ffmpeg.+-ss 60.+video-1-02\.m4a/s,
            ),
        )
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringMatching(/^\(\nset -e\n[\s\S]+\n\)$/),
        )
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "audio.split.completed",
                durationMs: expect.any(Number),
            }),
        )
    })

    it("rejects invalid chapter ranges before using the sandbox", async () => {
        await expect(
            splitAudio(mockEnv, sandboxId, downloadedAudio, [
                {...chapterTracks[0], endTime: 0},
            ]),
        ).rejects.toThrow("Invalid chapter range for Chapter One")

        expect(mockGetSandbox).not.toHaveBeenCalled()
    })

    it("removes chapter files when splitting fails", async () => {
        mockExec
            .mockResolvedValueOnce({
                success: false,
                stdout: "",
                stderr: "split failed\n" + "__YOTO_SPLIT_ERROR__\t1\n",
            })
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            splitAudio(mockEnv, sandboxId, downloadedAudio, chapterTracks),
        ).rejects.toThrow("Failed to split Chapter Two: split failed")

        expect(mockExec).toHaveBeenNthCalledWith(
            2,
            "rm -f '/tmp/video-1-01.m4a' '/tmp/video-1-02.m4a'",
        )
    })

    it("keeps the parent shell alive when a strict split batch fails", async () => {
        let parentShellOutput = ""
        mockExec
            .mockImplementationOnce(async (command: string) => {
                const result = await executeShell(
                    [
                        "rm() { :; }",
                        "ffmpeg() { return 1; }",
                        command,
                        "batch_status=$?",
                        "printf '__PARENT_SHELL_ALIVE__'",
                        'exit "$batch_status"',
                    ].join("\n"),
                )
                parentShellOutput = result.stdout
                return result
            })
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            splitAudio(mockEnv, sandboxId, downloadedAudio, chapterTracks),
        ).rejects.toThrow("Failed to split Chapter One: command failed")

        expect(parentShellOutput).toBe("__PARENT_SHELL_ALIVE__")
    })
})

describe("prepareAudio", () => {
    it("validates and hashes downloaded audio", async () => {
        mockExec.mockResolvedValueOnce(successfulCommand(preparedAudioRow()))

        const result = await prepareAudio(
            mockEnv,
            sandboxId,
            downloadedAudio,
            sourceTrack.title,
        )

        expect(result).toEqual(track)
        expect(mockExec).toHaveBeenCalledTimes(1)
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringMatching(
                /stat.+ffprobe.+sha256sum.+\/tmp\/video-1\.m4a/s,
            ),
        )
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringMatching(/^\(\nset -e\n[\s\S]+\n\)$/),
        )
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "audio.prepare.completed",
                trackCount: 1,
                durationMs: expect.any(Number),
            }),
        )
    })

    it("removes downloaded audio when validation fails", async () => {
        mockExec
            .mockResolvedValueOnce(
                successfulCommand(preparedAudioRow({size: "invalid"})),
            )
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareAudio(
                mockEnv,
                sandboxId,
                downloadedAudio,
                sourceTrack.title,
            ),
        ).rejects.toThrow("Failed to measure Test Track: invalid size")
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })

    it("identifies the track when a metadata command fails", async () => {
        mockExec
            .mockResolvedValueOnce({
                success: false,
                stdout: "",
                stderr:
                    "stat failed\n" + "__YOTO_PREPARE_ERROR__\t0\tmeasure\n",
            })
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareAudio(
                mockEnv,
                sandboxId,
                downloadedAudio,
                sourceTrack.title,
            ),
        ).rejects.toThrow("Failed to measure Test Track: stat failed")
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })
})

describe("prepareTrack", () => {
    it("rejects known long tracks before downloading", async () => {
        await expect(
            prepareTrack(mockEnv, sandboxId, {
                ...sourceTrack,
                duration: 3600.1,
            }),
        ).rejects.toThrow(
            "Test Track is too long for Yoto. Tracks must be 60 minutes or shorter.",
        )

        expect(mockGetSandbox).not.toHaveBeenCalled()
        expect(mockExec).not.toHaveBeenCalled()
    })

    it("downloads a track and returns its sandbox metadata", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand(preparedAudioRow()))

        const result = await prepareTrack(mockEnv, sandboxId, sourceTrack)

        expect(result).toEqual(track)
        expect(mockGetSandbox).toHaveBeenCalledWith(mockEnv.SANDBOX, sandboxId)
        expect(mockExec).toHaveBeenNthCalledWith(
            1,
            "rm -f '/tmp/video-1.m4a' '/tmp/video-1.m4a'.part",
        )
        expect(mockExec).toHaveBeenNthCalledWith(
            2,
            expect.stringContaining("yt-dlp --no-check-certificates"),
        )
        expect(mockExec).toHaveBeenNthCalledWith(
            3,
            expect.stringMatching(
                /stat.+ffprobe.+sha256sum.+\/tmp\/video-1\.m4a/s,
            ),
        )
    })

    it("removes a partial file when preparation fails", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce({
                success: false,
                stdout: "",
                stderr: "download failed",
            })
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareTrack(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow("Failed to download audio from YouTube")
        expect(mockExec).toHaveBeenLastCalledWith(
            "rm -f '/tmp/video-1.m4a' '/tmp/video-1.m4a'.part",
        )
    })

    it("rejects invalid file metadata and removes the file", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(
                successfulCommand(preparedAudioRow({hash: "not-a-hash"})),
            )
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareTrack(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow("Failed to hash Test Track: invalid SHA-256")
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })

    it("rejects tracks longer than Yoto's limit", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(
                successfulCommand(
                    preparedAudioRow({
                        size: "99999999",
                        duration: "3600.1",
                    }),
                ),
            )
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareTrack(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow(
            "Test Track is too long for Yoto. Tracks must be 60 minutes or shorter.",
        )
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })

    it("rejects tracks larger than Yoto's limit", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(
                successfulCommand(
                    preparedAudioRow({
                        size: "100000001",
                        duration: "3600",
                    }),
                ),
            )
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareTrack(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow(
            "Test Track is too large for Yoto. Tracks must be 100 MB or smaller.",
        )
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })

    it("reports both limits when a track exceeds both", async () => {
        mockExec
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(successfulCommand())
            .mockResolvedValueOnce(
                successfulCommand(
                    preparedAudioRow({
                        size: "100000001",
                        duration: "3600.1",
                    }),
                ),
            )
            .mockResolvedValueOnce(successfulCommand())

        await expect(
            prepareTrack(mockEnv, sandboxId, sourceTrack),
        ).rejects.toThrow(
            "Test Track is too long and too large for Yoto. Tracks must be 60 minutes or shorter and 100 MB or smaller.",
        )
        expect(mockExec).toHaveBeenLastCalledWith("rm -f '/tmp/video-1.m4a'")
    })
})

describe("prepareTracks", () => {
    const chapterTracks = [
        {
            id: "video-1-01",
            sourceId: sourceTrack.id,
            title: "Chapter One",
            url: sourceTrack.url,
            duration: 60,
            startTime: 0,
            endTime: 60,
        },
        {
            id: "video-1-02",
            sourceId: sourceTrack.id,
            title: "Chapter Two",
            url: sourceTrack.url,
            duration: 120,
            startTime: 60,
            endTime: 180,
        },
    ]

    it("downloads once and prepares each chapter in order", async () => {
        mockExec.mockImplementation((command: string) => {
            if (command.includes("\nset -e\n")) {
                return successfulCommand(
                    preparedAudioRow({index: 0, duration: "60"}) +
                        preparedAudioRow({index: 1, duration: "120"}),
                )
            }
            return successfulCommand()
        })

        const result = await prepareTracks(
            mockEnv,
            sandboxId,
            {
                ...sourceTrack,
                duration: 180,
                chapters: [
                    {title: "Chapter One", startTime: 0, endTime: 60},
                    {title: "Chapter Two", startTime: 60, endTime: 180},
                ],
            },
            chapterTracks,
        )

        expect(result).toEqual([
            {
                path: "/tmp/video-1-01.m4a",
                filename: "video-1-01.m4a",
                contentType: "audio/mp4",
                sha256: "a".repeat(64),
                byteLength: 123456,
            },
            {
                path: "/tmp/video-1-02.m4a",
                filename: "video-1-02.m4a",
                contentType: "audio/mp4",
                sha256: "a".repeat(64),
                byteLength: 123456,
            },
        ])

        const commands = mockExec.mock.calls.map(([command]) => command)
        expect(
            commands.filter(command => command.includes("yt-dlp")).length,
        ).toBe(1)
        const splitCommand = commands.find(command =>
            command.includes("ffmpeg"),
        )
        expect(splitCommand?.match(/ffmpeg/g)).toHaveLength(2)
        expect(
            commands.filter(command => command.includes("stat -c")).length,
        ).toBe(1)
        expect(commands.find(command => command.includes("stat -c"))).toMatch(
            /video-1-01\.m4a.+video-1-02\.m4a/s,
        )
        expect(commands.at(-1)).toBe("rm -f '/tmp/video-1.m4a'")
    })

    it("uses the existing whole-video preparation path", async () => {
        mockExec.mockImplementation((command: string) => {
            if (command.includes("\nset -e\n")) {
                return successfulCommand(preparedAudioRow({duration: "180"}))
            }
            return successfulCommand()
        })

        const result = await prepareTracks(
            mockEnv,
            sandboxId,
            {...sourceTrack, duration: 180},
            [
                {
                    id: sourceTrack.id,
                    sourceId: sourceTrack.id,
                    title: sourceTrack.title,
                    url: sourceTrack.url,
                    duration: 180,
                },
            ],
        )

        expect(result).toEqual([track])
        expect(
            mockExec.mock.calls.filter(([command]) =>
                command.startsWith("ffmpeg "),
            ),
        ).toHaveLength(0)
    })

    it("uses a caller-provided work id for the sandbox file", async () => {
        mockExec.mockImplementation((command: string) => {
            if (command.includes("\nset -e\n")) {
                return successfulCommand(preparedAudioRow({duration: "180"}))
            }
            return successfulCommand()
        })

        const [result] = await prepareTracks(
            mockEnv,
            sandboxId,
            sourceTrack,
            [
                {
                    id: sourceTrack.id,
                    sourceId: sourceTrack.id,
                    title: sourceTrack.title,
                    url: sourceTrack.url,
                    duration: 180,
                },
            ],
            "video-1-occurrence-2",
        )

        expect(result).toMatchObject({
            path: "/tmp/video-1-occurrence-2.m4a",
            filename: "video-1-occurrence-2.m4a",
        })
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringContaining("-o '/tmp/video-1-occurrence-2.m4a'"),
        )
    })

    it("rejects tracks from a different source before downloading", async () => {
        await expect(
            prepareTracks(mockEnv, sandboxId, sourceTrack, [
                {...chapterTracks[0], sourceId: "video-2"},
            ]),
        ).rejects.toThrow("Tracks do not belong to Test Track")

        expect(mockGetSandbox).not.toHaveBeenCalled()
    })

    it("removes the source and chapter files when preparation fails", async () => {
        mockExec.mockImplementation((command: string) => {
            if (command.includes("\nset -e\n")) {
                return successfulCommand(
                    preparedAudioRow({index: 0, duration: "60"}) +
                        preparedAudioRow({
                            index: 1,
                            size: "invalid",
                            duration: "120",
                        }),
                )
            }
            return successfulCommand()
        })

        await expect(
            prepareTracks(
                mockEnv,
                sandboxId,
                {...sourceTrack, duration: 180},
                chapterTracks,
            ),
        ).rejects.toThrow("Failed to measure Chapter Two: invalid size")

        const commands = mockExec.mock.calls.map(([command]) => command)
        expect(commands).toContain("rm -f '/tmp/video-1.m4a'")
        expect(commands).toContain("rm -f '/tmp/video-1-01.m4a'")
        expect(commands).toContain("rm -f '/tmp/video-1-02.m4a'")
    })

    it("removes every file when batch metadata is incomplete", async () => {
        mockExec.mockImplementation((command: string) => {
            if (command.includes("\nset -e\n")) {
                return successfulCommand(
                    preparedAudioRow({index: 0, duration: "60"}),
                )
            }
            return successfulCommand()
        })

        await expect(
            prepareTracks(
                mockEnv,
                sandboxId,
                {...sourceTrack, duration: 180},
                chapterTracks,
            ),
        ).rejects.toThrow("Failed to prepare audio: incomplete metadata")

        const commands = mockExec.mock.calls.map(([command]) => command)
        expect(commands).toContain("rm -f '/tmp/video-1.m4a'")
        expect(commands).toContain("rm -f '/tmp/video-1-01.m4a'")
        expect(commands).toContain("rm -f '/tmp/video-1-02.m4a'")
    })
})

describe("getPlaylistInfo", () => {
    it("includes duration and chapter markers for a video", async () => {
        mockExec.mockResolvedValueOnce(
            successfulCommand(
                JSON.stringify({
                    id: "video-1",
                    title: "Test Track",
                    duration: 180.5,
                    chapters: [
                        {
                            title: "Chapter One",
                            start_time: 0,
                            end_time: 90,
                        },
                        {
                            title: "Chapter Two",
                            start_time: 90,
                            end_time: 180.5,
                        },
                    ],
                }),
            ),
        )

        const result = await getPlaylistInfo(
            mockEnv,
            sandboxId,
            sourceTrack.url,
        )

        expect(result.videos).toEqual([
            {
                ...sourceTrack,
                duration: 180.5,
                chapters: [
                    {
                        title: "Chapter One",
                        startTime: 0,
                        endTime: 90,
                    },
                    {
                        title: "Chapter Two",
                        startTime: 90,
                        endTime: 180.5,
                    },
                ],
            },
        ])
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringContaining("--dump-single-json"),
        )
        expect(mockExec).toHaveBeenCalledWith(
            expect.stringContaining("--skip-download --no-playlist"),
        )
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            expect.objectContaining({
                message: "youtube.inspect.completed",
                durationMs: expect.any(Number),
            }),
        )
    })

    it("rejects malformed video JSON", async () => {
        mockExec.mockResolvedValueOnce(successfulCommand("not-json"))

        await expect(
            getPlaylistInfo(mockEnv, sandboxId, sourceTrack.url),
        ).rejects.toThrow("Failed to parse video info")
    })
})

describe("uploadTrack", () => {
    it("uploads from the sandbox without putting the signed URL in the command", async () => {
        const uploadUrl =
            "https://uploads.example.com/audio?signature=super-secret"
        mockExec.mockResolvedValueOnce(successfulCommand())

        await uploadTrack(mockEnv, sandboxId, track, uploadUrl)

        expect(mockExec).toHaveBeenCalledOnce()
        const [command, options] = mockExec.mock.calls[0]
        expect(command).toContain("curl --fail --silent --show-error")
        expect(command).toContain("--header 'Content-Type: audio/mp4'")
        expect(command).toContain("--upload-file '/tmp/video-1.m4a'")
        expect(command).toContain('"$YOTO_UPLOAD_URL"')
        expect(command).not.toContain(uploadUrl)
        expect(options).toEqual({env: {YOTO_UPLOAD_URL: uploadUrl}})
    })

    it("rejects non-HTTPS upload URLs before calling the sandbox", async () => {
        await expect(
            uploadTrack(
                mockEnv,
                sandboxId,
                track,
                "http://uploads.example.com/audio",
            ),
        ).rejects.toThrow("Invalid Yoto upload URL")

        expect(mockGetSandbox).not.toHaveBeenCalled()
        expect(mockExec).not.toHaveBeenCalled()
    })

    it("reports failed sandbox uploads", async () => {
        mockExec.mockResolvedValueOnce({
            success: false,
            stdout: "",
            stderr: "HTTP 403",
        })

        await expect(
            uploadTrack(
                mockEnv,
                sandboxId,
                track,
                "https://uploads.example.com/audio",
            ),
        ).rejects.toThrow("The audio upload to Yoto failed.")
    })
})

describe("removeTrack", () => {
    it("removes the prepared file from the sandbox", async () => {
        mockExec.mockResolvedValueOnce(successfulCommand())

        await removeTrack(mockEnv, sandboxId, track)

        expect(mockExec).toHaveBeenCalledWith("rm -f '/tmp/video-1.m4a'")
    })
})

describe("destroySandbox", () => {
    it("destroys the import sandbox", async () => {
        mockDestroy.mockResolvedValueOnce(undefined)

        await destroySandbox(mockEnv, sandboxId)

        expect(mockGetSandbox).toHaveBeenCalledWith(mockEnv.SANDBOX, sandboxId)
        expect(mockDestroy).toHaveBeenCalledOnce()
    })
})
