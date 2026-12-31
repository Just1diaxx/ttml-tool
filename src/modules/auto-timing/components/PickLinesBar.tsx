import { Button, Flex, Text } from "@radix-ui/themes";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useTranslation } from "react-i18next";
import { lyricLinesAtom, selectedLinesAtom } from "$/states/main";
import { linesInScope } from "../logic/line-scope";
import { autoTimingDialogAtom, autoTimingPickAtom } from "../states";
import styles from "./PickLinesBar.module.css";

/** Above the editor while the lines to auto-time are being selected there. */
export const PickLinesBar = () => {
	const [pick, setPick] = useAtom(autoTimingPickAtom);
	const dialogOpen = useAtomValue(autoTimingDialogAtom);
	return pick && !dialogOpen ? <Bar onCancel={() => setPick(null)} /> : null;
};

const Bar = ({ onCancel }: { onCancel: () => void }) => {
	const { t } = useTranslation();
	const lyrics = useAtomValue(lyricLinesAtom);
	const selected = useAtomValue(selectedLinesAtom);
	const openDialog = useSetAtom(autoTimingDialogAtom);
	const count = linesInScope("selected", lyrics, selected).length;
	return (
		<Flex className={styles.bar} align="center" gap="3" px="4" py="2">
			<Text size="2" className={styles.hint}>
				{t(
					"autoTiming.pickHint",
					"Select the lines to time. Ctrl or Cmd+click adds a line, Shift+click selects up to it.",
				)}
			</Text>
			<Text size="2" color="gray" className={styles.count} role="status">
				{t("autoTiming.pickCount", "Lines selected: {count}", { count })}
			</Text>
			<Button variant="soft" color="gray" onClick={onCancel}>
				{t("common.cancel", "Cancel")}
			</Button>
			<Button disabled={count === 0} onClick={() => openDialog(true)}>
				{t("autoTiming.pickContinue", "Continue")}
			</Button>
		</Flex>
	);
};
