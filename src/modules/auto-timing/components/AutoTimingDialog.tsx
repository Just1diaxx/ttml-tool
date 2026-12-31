import { Warning16Regular } from "@fluentui/react-icons";
import { Button, Callout, Dialog, Flex, Select, Text } from "@radix-ui/themes";
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChoiceList } from "$/components/ChoiceList";
import { InlineAlert } from "$/components/InlineAlert";
import { SearchSelect } from "$/components/SearchSelect";
import { useLoadAudio } from "$/hooks/useLoadAudio";
import { audioTracksAtom } from "$/modules/audio/states";
import { getLineDisplayNumbers } from "$/modules/lyric-editor/utils/line-numbers";
import {
	lyricLinesAtom,
	previousToolModeAtom,
	selectedLinesAtom,
	selectedWordsAtom,
	ToolMode,
	toolModeAtom,
} from "$/states/main";
import type { LyricLine } from "$/types/ttml";
import type { TimingLevel, TimingResult } from "../engine/types";
import { guessLyricsLanguage, SONG_LANGUAGES } from "../logic/language";
import {
	hasIntro,
	LINE_SCOPES,
	type LineScope,
	linesInScope,
} from "../logic/line-scope";
import {
	applyTimedLines,
	detectTimingLevel,
	hasAnyTiming,
	hasLetters,
	isUsable,
	prepareLyrics,
} from "../logic/lyric-words";
import {
	isModelDownloaded,
	type ListeningModel,
	type ModelBuild,
	modelBytes,
	pickModelBuild,
} from "../logic/models";
import { overallProgress } from "../logic/progress";
import { pickTrackToHear, toListeningAudio } from "../logic/song-audio";
import {
	type AutoTimingTask,
	autoTimingDialogAtom,
	autoTimingPickAtom,
	listeningModelAtom,
} from "../states";
import { AutoTimingError, runAutoTiming } from "../worker/client";
import type { AutoTimingFailure, AutoTimingProgress } from "../worker/protocol";
import styles from "./AutoTimingDialog.module.css";

/** A language code, or "auto". */
type Language = string;

interface UnsureLine {
	id: string;
	number: number;
	text: string;
}

interface Finished {
	result: TimingResult;
	unsure: UnsureLine[];
	/** Whether some lines were left as they were. */
	partial: boolean;
}

interface StartOptions {
	/** Ids of the lines to time. */
	wanted: ReadonlySet<string>;
	level: TimingLevel;
	language: Language;
	model: ListeningModel;
	build: ModelBuild;
}

type Phase =
	| { name: "setup"; failure?: { reason: AutoTimingFailure; message: string } }
	| { name: "running"; progress?: AutoTimingProgress }
	| { name: "finished"; finished: Finished };

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/**
 * Times the lyrics by listening to the song, on this device. Everything it
 * changes is one step of undo.
 */
export const AutoTimingDialog = memo(() => {
	const [open, setOpen] = useAtom(autoTimingDialogAtom);
	// Set while listening, when a stray click outside shouldn't end it.
	const busy = useRef(false);
	return (
		<Dialog.Root open={open} onOpenChange={setOpen}>
			<Dialog.Content
				maxWidth="520px"
				onInteractOutside={(event) => {
					if (busy.current) event.preventDefault();
				}}
			>
				<DialogBody
					onClose={() => setOpen(false)}
					onBusyChange={(value) => {
						busy.current = value;
					}}
				/>
			</Dialog.Content>
		</Dialog.Root>
	);
});

// Mounted only while the dialog shows, so closing it stops the listening.
const DialogBody = ({
	onClose,
	onBusyChange,
}: {
	onClose: () => void;
	onBusyChange: (busy: boolean) => void;
}) => {
	const { t } = useTranslation();
	const store = useStore();
	const setSelectedLines = useSetAtom(selectedLinesAtom);
	const setSelectedWords = useSetAtom(selectedWordsAtom);
	const [phase, setPhase] = useState<Phase>({ name: "setup" });
	const running = useRef<AbortController | null>(null);

	useEffect(() => () => running.current?.abort(), []);

	const start = async (options: StartOptions) => {
		const tracks = store.get(audioTracksAtom);
		const track = pickTrackToHear(tracks);
		const buffer = track && tracks[track]?.buffer;
		if (!buffer) return;
		const controller = new AbortController();
		running.current = controller;
		onBusyChange(true);
		setPhase({ name: "running" });
		try {
			const original = store.get(lyricLinesAtom).lyricLines;
			const prepared = prepareLyrics(original, options.level, options.wanted);
			const result = await runAutoTiming(
				{
					model: options.model,
					build: options.build,
					audio: await toListeningAudio(buffer),
					vocalsOnly: track === "vocals",
					language:
						options.language === "auto"
							? (guessLyricsLanguage(original) ?? null)
							: options.language,
					level: options.level,
					lines: prepared.lines,
				},
				(progress) => {
					if (!controller.signal.aborted)
						setPhase({ name: "running", progress });
				},
				controller.signal,
			);
			if (controller.signal.aborted) return;
			if (!result.mismatch) {
				const current = store.get(lyricLinesAtom);
				const lyricLines = applyTimedLines(
					current.lyricLines,
					original,
					prepared,
					result.lines,
					result.outcome === "checked",
				);
				if (
					lyricLines.some((line, index) => line !== current.lyricLines[index])
				)
					store.set(lyricLinesAtom, { ...current, lyricLines });
			}
			setPhase({
				name: "finished",
				finished: {
					result,
					unsure: unsureLines(original, result),
					partial: original.some(
						(line) => isUsable(line) && !options.wanted.has(line.id),
					),
				},
			});
		} catch (error) {
			if (controller.signal.aborted) return;
			setPhase({
				name: "setup",
				failure:
					error instanceof AutoTimingError
						? { reason: error.reason, message: error.message }
						: { reason: "other", message: String(error) },
			});
		} finally {
			if (running.current === controller) {
				running.current = null;
				onBusyChange(false);
			}
		}
	};

	const selectUnsure = (unsure: UnsureLine[]) => {
		setSelectedWords(new Set());
		setSelectedLines(new Set(unsure.map((line) => line.id)));
		onClose();
	};

	const pickLines = (choices: { task: AutoTimingTask; language: Language }) => {
		const mode = store.get(toolModeAtom);
		if (mode !== ToolMode.Edit) {
			// Elsewhere the selected line is only where syncing goes on.
			setSelectedLines(new Set());
			store.set(previousToolModeAtom, mode);
			store.set(toolModeAtom, ToolMode.Edit);
		}
		setSelectedWords(new Set());
		store.set(autoTimingPickAtom, choices);
		onClose();
	};

	return (
		<>
			<Dialog.Title>{t("autoTiming.title", "Auto-time lyrics")}</Dialog.Title>
			<Dialog.Description size="2" color="gray">
				{t(
					"autoTiming.description",
					"Listens to the song and times your lyrics. Both stay on this device.",
				)}
			</Dialog.Description>
			{/* Kept mounted, so a failed run comes back to the same choices. */}
			<div hidden={phase.name !== "setup"}>
				<Setup
					failure={phase.name === "setup" ? phase.failure : undefined}
					onStart={start}
					onPickLines={pickLines}
				/>
			</div>
			{phase.name === "running" && <Running progress={phase.progress} />}
			{phase.name === "finished" && (
				<Results
					finished={phase.finished}
					onSelectUnsure={selectUnsure}
					onClose={onClose}
				/>
			)}
		</>
	);
};

function unsureLines(
	original: readonly LyricLine[],
	result: TimingResult,
): UnsureLine[] {
	const numbers = getLineDisplayNumbers(original);
	return result.unsure
		.map((source) => ({ line: original[source], number: numbers[source] }))
		.filter(({ line }) => hasLetters(line))
		.sort((a, b) => a.number - b.number)
		.map(({ line, number }) => ({
			id: line.id,
			number,
			text: line.words.map((word) => word.word).join(""),
		}));
}

const Setup = ({
	failure,
	onStart,
	onPickLines,
}: {
	failure?: { reason: AutoTimingFailure; message: string };
	onStart: (options: StartOptions) => void;
	onPickLines: (choices: { task: AutoTimingTask; language: Language }) => void;
}) => {
	const { t, i18n } = useTranslation();
	const { loadAudio } = useLoadAudio();
	const track = pickTrackToHear(useAtomValue(audioTracksAtom));
	const [model, setModel] = useAtom(listeningModelAtom);
	const lyrics = useAtomValue(lyricLinesAtom);
	const selected = useAtomValue(selectedLinesAtom);
	// Back from selecting lines in the editor, with the choices made before.
	const [pick, setPick] = useAtom(autoTimingPickAtom);
	const [scope, setScope] = useState<LineScope>(pick ? "selected" : "all");
	const [language, setLanguage] = useState<Language>(pick?.language ?? "auto");
	const [build, setBuild] = useState<ModelBuild>();
	const [downloaded, setDownloaded] = useState<
		Partial<Record<ListeningModel, boolean>>
	>({});
	const scopes = useMemo(
		() =>
			new Map(
				LINE_SCOPES.map((value) => [
					value,
					linesInScope(value, lyrics, selected),
				]),
			),
		[lyrics, selected],
	);
	const lines = scopes.get(scope) ?? [];
	const total = scopes.get("all")?.length ?? 0;
	const introKnown = useMemo(() => hasIntro(lyrics), [lyrics]);
	const level = detectTimingLevel(lines);
	const replaces = hasAnyTiming(lines);
	const [task, setTask] = useState<AutoTimingTask>(pick?.task ?? "keep");

	useEffect(() => setPick(null), [setPick]);

	useEffect(() => {
		let current = true;
		void pickModelBuild().then((picked) => {
			if (current) setBuild(picked);
		});
		return () => {
			current = false;
		};
	}, []);

	// The graphics card said it could, then couldn't.
	const gpuFailed = failure?.reason === "gpu";
	useEffect(() => {
		if (gpuFailed) setBuild("cpu");
	}, [gpuFailed]);

	// Asked again after a failure, which may have come after the download.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		if (!build) return;
		let current = true;
		void Promise.all([
			isModelDownloaded("fast", build),
			isModelDownloaded("accurate", build),
		]).then(([fast, accurate]) => {
			if (current) setDownloaded({ fast, accurate });
		});
		return () => {
			current = false;
		};
	}, [build, failure]);

	const languageOptions = useMemo(() => {
		const names = new Intl.DisplayNames([i18n.language, "en"], {
			type: "language",
		});
		const named = SONG_LANGUAGES.map((value) => ({
			value,
			label: names.of(value) ?? value,
		})).sort((a, b) => a.label.localeCompare(b.label, i18n.language));
		return [
			{
				value: "auto",
				label: t("autoTiming.languageAuto", "Detect automatically"),
			},
			...named,
		];
	}, [i18n.language, t]);

	const modelNote = (value: ListeningModel) =>
		build && (
			<Text size="1" color="gray">
				{downloaded[value]
					? t("autoTiming.downloaded", "Downloaded")
					: t("autoTiming.downloadSize", "{size} MB download", {
							size: megabytes(modelBytes(value, build)),
						})}
			</Text>
		);

	const failureText =
		failure &&
		{
			"not-heard": t(
				"autoTiming.failedNotHeard",
				"Too few of these lyrics were heard in the song. Check that they belong together, or try another language or the accurate model.",
			),
			download: t(
				"autoTiming.failedDownload",
				"The model didn't download. Check your connection and free disk space, then try again.",
			),
			gpu: t(
				"autoTiming.failedGpu",
				"The graphics card couldn't run the model. Start again to use the processor instead.",
			),
			other: t("autoTiming.failedOther", "Auto-timing stopped: {message}", {
				message: failure.message,
			}),
		}[failure.reason];

	const taskLabel = t("autoTiming.task", "What to do");
	const modelLabel = t("autoTiming.model", "Listening model");
	const languageLabel = t("autoTiming.language", "Song language");
	const scopeLabel = t("autoTiming.scope", "Lines to time");
	const scopeNames: Record<LineScope, string> = {
		all: t("autoTiming.scopeAll", "All lines, also timed ones"),
		"all-except-intro": t(
			"autoTiming.scopeAllNoIntro",
			"All lines, except the intro",
		),
		main: t("autoTiming.scopeMain", "All main lines"),
		"main-except-intro": t(
			"autoTiming.scopeMainNoIntro",
			"All main lines, except the intro",
		),
		untimed: t("autoTiming.scopeUntimed", "Untimed lines"),
		"untimed-main": t("autoTiming.scopeUntimedMain", "Untimed main lines"),
		"untimed-main-except-intro": t(
			"autoTiming.scopeUntimedMainNoIntro",
			"Untimed main lines, except the intro",
		),
		selected: t("autoTiming.scopeSelected", "Lines selected in the editor"),
	};
	const scopeItem = (value: LineScope) => (
		<Select.Item
			key={value}
			value={value}
			// Selecting lines comes after choosing to.
			disabled={
				value !== "selected" &&
				(!scopes.get(value)?.length ||
					(value.endsWith("except-intro") && !introKnown))
			}
		>
			{scopeNames[value]}
		</Select.Item>
	);
	const canStart = !!track && !!build && lines.length > 0;

	return (
		<>
			<Flex direction="column" gap="4" mt="4">
				<Flex direction="column" gap="2">
					<Text size="2" weight="medium">
						{scopeLabel}
					</Text>
					<Select.Root
						value={scope}
						onValueChange={(value) => setScope(value as LineScope)}
					>
						<Select.Trigger aria-label={scopeLabel} />
						<Select.Content>
							{LINE_SCOPES.filter((value) => /^(all|main)/.test(value)).map(
								scopeItem,
							)}
							<Select.Separator />
							{LINE_SCOPES.filter((value) => value.startsWith("untimed")).map(
								scopeItem,
							)}
							<Select.Separator />
							{scopeItem("selected")}
						</Select.Content>
					</Select.Root>
					<Flex align="center" justify="between" gap="3">
						<Text size="1" color="gray">
							{t("autoTiming.scopeCount", "Lines chosen: {count} of {total}.", {
								count: lines.length,
								total,
							})}
							{lines.length > 0 &&
								lines.length < total &&
								` ${t("autoTiming.scopeRest", "The others stay as they are.")}`}
							{!introKnown &&
								scope !== "selected" &&
								` ${t(
									"autoTiming.scopeNoIntro",
									"To leave out the intro, give its lines an Intro section first.",
								)}`}
						</Text>
						{scope === "selected" && (
							<Button
								variant="soft"
								onClick={() => onPickLines({ task, language })}
							>
								{t("autoTiming.pick", "Select lines")}
							</Button>
						)}
					</Flex>
				</Flex>
				{level !== "plain" && (
					<Flex direction="column" gap="2">
						<Text size="2" weight="medium">
							{taskLabel}
						</Text>
						<ChoiceList<AutoTimingTask>
							label={taskLabel}
							value={task}
							onValueChange={setTask}
							choices={[
								level === "word"
									? {
											value: "keep",
											title: t("autoTiming.taskCheck", "Check the timing"),
											detail: t(
												"autoTiming.taskCheckDesc",
												"Moves it where the song is earlier or later",
											),
										}
									: {
											value: "keep",
											title: t(
												"autoTiming.taskWords",
												"Time the words in each line",
											),
											detail: t(
												"autoTiming.taskWordsDesc",
												"Uses the line timing you have",
											),
										},
								{
									value: "all",
									title: t("autoTiming.taskAll", "Time every word"),
									detail: t(
										"autoTiming.taskAllDesc",
										"Replaces the timing you have",
									),
								},
							]}
						/>
					</Flex>
				)}
				{level === "plain" && replaces && (
					<Text size="2" color="gray">
						{t(
							"autoTiming.replaces",
							"Some lines are already timed. Their timing is replaced too.",
						)}
					</Text>
				)}
				<Flex direction="column" gap="2">
					<Text size="2" weight="medium">
						{modelLabel}
					</Text>
					<ChoiceList<ListeningModel>
						label={modelLabel}
						value={model}
						onValueChange={setModel}
						choices={[
							{
								value: "fast",
								title: t("autoTiming.modelFast", "Fast"),
								detail: t("autoTiming.modelFastDesc", "Good for clear voices"),
								trailing: modelNote("fast"),
							},
							{
								value: "accurate",
								title: t("autoTiming.modelAccurate", "Accurate"),
								detail: t(
									"autoTiming.modelAccurateDesc",
									"Slower, better with buried voices",
								),
								trailing: modelNote("accurate"),
							},
						]}
					/>
					<Text size="1" color="gray">
						{t(
							"autoTiming.downloadNote",
							"A model downloads once from huggingface.co and then works offline.",
						)}
						{build === "cpu" &&
							` ${t(
								"autoTiming.slowNote",
								"Without a supported graphics card, timing a song takes several minutes.",
							)}`}
					</Text>
				</Flex>
				<Flex direction="column" gap="2">
					<Text size="2" weight="medium">
						{languageLabel}
					</Text>
					<SearchSelect
						value={language}
						options={languageOptions}
						onValueChange={setLanguage}
						label={languageLabel}
						placeholder={languageLabel}
						searchPlaceholder={t(
							"autoTiming.languageSearch",
							"Search languages",
						)}
						emptyText={t("autoTiming.languageEmpty", "No languages match")}
					/>
				</Flex>
				{track === "vocals" && (
					<Text size="2" color="gray">
						{t(
							"autoTiming.usesVocals",
							"Listens to the vocals you loaded, which are easier to understand.",
						)}
					</Text>
				)}
				{!track && (
					<Flex align="center" justify="between" gap="3">
						<Text size="2" color="gray">
							{t("autoTiming.noAudio", "Load the song to start.")}
						</Text>
						<Button variant="soft" onClick={() => void loadAudio()}>
							{t("spectrogram.loadAudio", "Load audio file")}
						</Button>
					</Flex>
				)}
				{failureText && <InlineAlert>{failureText}</InlineAlert>}
			</Flex>
			<Flex justify="end" gap="3" mt="5">
				<Dialog.Close>
					<Button variant="soft" color="gray">
						{t("common.cancel", "Cancel")}
					</Button>
				</Dialog.Close>
				<Button
					disabled={!canStart}
					onClick={() => {
						if (build)
							onStart({
								wanted: new Set(lines.map((line) => line.id)),
								level: task === "all" ? "plain" : level,
								language,
								model,
								build,
							});
					}}
				>
					{t("autoTiming.start", "Start")}
				</Button>
			</Flex>
		</>
	);
};

const Running = ({ progress }: { progress?: AutoTimingProgress }) => {
	const { t } = useTranslation();
	const stage = progress?.stage ?? "loading";
	const share = overallProgress(stage, progress?.progress ?? 0);
	const label = {
		downloading: t(
			"autoTiming.stageDownloading",
			"Downloading the model: {loaded} of {total} MB",
			{
				loaded: megabytes(progress?.loaded ?? 0),
				total: megabytes(progress?.total ?? 0),
			},
		),
		loading: t("autoTiming.stageLoading", "Getting the model ready"),
		listening: t("autoTiming.stageListening", "Listening to the song"),
		missed: t("autoTiming.stageMissed", "Listening again to the unclear parts"),
		closer: t("autoTiming.stageCloser", "Checking a few lines at a time"),
		aligning: t("autoTiming.stageAligning", "Placing the words"),
	}[stage];
	return (
		<>
			<Flex direction="column" gap="3" mt="5">
				<Flex justify="between" gap="4">
					<Text size="2" className={styles.stage}>
						{label}
					</Text>
					<Text size="2" color="gray" className={styles.stage}>
						{Math.round(share * 100)}%
					</Text>
				</Flex>
				<div
					className={styles.track}
					role="progressbar"
					aria-label={label}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={Math.round(share * 100)}
				>
					<div
						// A new bar after the download, rather than one running back.
						key={stage === "downloading" ? "download" : "listen"}
						className={styles.fill}
						style={{ transform: `scaleX(${share})` }}
					/>
				</div>
			</Flex>
			<Flex justify="end" mt="5">
				<Dialog.Close>
					<Button variant="soft" color="gray">
						{t("common.cancel", "Cancel")}
					</Button>
				</Dialog.Close>
			</Flex>
		</>
	);
};

const Results = ({
	finished: { result, unsure, partial },
	onSelectUnsure,
	onClose,
}: {
	finished: Finished;
	onSelectUnsure: (unsure: UnsureLine[]) => void;
	onClose: () => void;
}) => {
	const { t } = useTranslation();
	const changed =
		!result.mismatch &&
		(result.outcome !== "checked" ||
			result.moved !== undefined ||
			!!result.refitted);
	const summary = () => {
		if (result.mismatch)
			return t(
				"autoTiming.doneMismatch",
				"The timing doesn't fit this song, and too little was understood to correct it. Nothing was changed.",
			);
		if (partial && result.outcome !== "checked")
			return t("autoTiming.doneChosen", "The lines you chose are timed.");
		if (result.outcome === "timed")
			return t("autoTiming.doneTimed", "Every word is timed.");
		if (result.outcome === "words-timed")
			return t("autoTiming.doneWords", "The words in each line are timed.");
		if (result.refitted)
			return t(
				"autoTiming.doneRefitted",
				"The timing was made for another version of the song. It now fits this one.",
			);
		if (result.moved !== undefined)
			return t(
				"autoTiming.doneMoved",
				"The timing was {seconds} s off and is now corrected.",
				{ seconds: Math.abs(result.moved).toFixed(2) },
			);
		return t(
			"autoTiming.doneFits",
			"The timing fits the song. Nothing was changed.",
		);
	};
	return (
		<>
			<Flex direction="column" gap="3" mt="4" role="status">
				<Text size="3" weight="medium">
					{summary()}
				</Text>
				{changed && (
					<Text size="2" color="gray">
						{t("autoTiming.doneCheck", "Undo brings the old timing back.")}
					</Text>
				)}
				{unsure.length > 0 && (
					<>
						<Text size="2">
							{t(
								"autoTiming.unsure",
								"{count, plural, one {# line wasn't heard clearly, so its timing is a guess:} other {# lines weren't heard clearly, so their timing is a guess:}}",
								{ count: unsure.length },
							)}
						</Text>
						{/* It scrolls, so it has to be reachable by keyboard. */}
						<ul className={styles.unsure} tabIndex={0}>
							{unsure.map((line) => (
								<li key={line.id}>
									<Text size="2" color="gray" className={styles.number}>
										{line.number}
									</Text>
									<Text size="2">{line.text}</Text>
								</li>
							))}
						</ul>
					</>
				)}
				{!result.mismatch && (
					<Callout.Root color="amber" size="1">
						<Callout.Icon>
							<Warning16Regular aria-hidden />
						</Callout.Icon>
						<Callout.Text>
							{t(
								"autoTiming.reviewAll",
								"Play back and review the whole song, not just the lines flagged as guesses. Unflagged lines can be off too.",
							)}
						</Callout.Text>
					</Callout.Root>
				)}
			</Flex>
			<Flex justify="end" gap="3" mt="5">
				{unsure.length > 0 && (
					<Button variant="soft" onClick={() => onSelectUnsure(unsure)}>
						{t("autoTiming.selectUnsure", "Select these lines")}
					</Button>
				)}
				<Button onClick={onClose}>{t("autoTiming.close", "Done")}</Button>
			</Flex>
		</>
	);
};
