"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { NotionIconBadge, getCourseNotionIcon } from "@/components/ui/notion-icons";
import { findNextUpcomingExam, type ExamRecord } from "@/src/core";
import { HandoffBanner } from "@/components/handoff-banner";

export function NextExamPill() {
	const router = useRouter();
	const [exams, setExams] = useState<ExamRecord[]>([]);
	const [now, setNow] = useState<Date>(() => new Date());

	useEffect(() => {
		let cancelled = false;
		const load = () => {
			void fetch("/api/exams", { cache: "no-store" })
				.then((r) => (r.ok ? r.json() : null))
				.then((data: { exams?: ExamRecord[] } | null) => {
					if (cancelled || !data?.exams) return;
					setExams(data.exams);
					setNow(new Date());
				})
				.catch(() => {});
		};
		load();

		const onVisibilityChange = () => {
			if (document.visibilityState === "visible") {
				setNow(new Date());
				load();
			}
		};
		document.addEventListener("visibilitychange", onVisibilityChange);
		const timer = setInterval(() => {
			setNow(new Date());
		}, 60_000);

		return () => {
			cancelled = true;
			document.removeEventListener("visibilitychange", onVisibilityChange);
			clearInterval(timer);
		};
	}, []);

	const next = findNextUpcomingExam(exams, now);

	const courseSpec = next ? getCourseNotionIcon(next.exam.courseName || next.exam.title) : null;
	const inReminderWindow = next ? next.daysLeft <= next.exam.reminderDays : false;
	const countdownText = !next
		? ""
		: next.inProgress
			? "进行中"
			: next.daysLeft === 0
				? "今天开考"
				: next.daysLeft === 1
					? "明天开考"
					: `还有 ${next.daysLeft} 天`;

	return (
		<div className="pointer-events-none ml-auto flex max-w-[calc(100vw-68px)] flex-wrap items-center justify-end gap-2">
			<HandoffBanner compact />
			{next && (
				<button
					type="button"
					onClick={() => router.push(`/exams?date=${encodeURIComponent(next.exam.date)}`)}
					title={`${next.exam.title} (${next.exam.date})`}
					className={
						inReminderWindow
							? "pointer-events-auto inline-flex max-w-[calc(100vw-68px)] items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-xs font-medium text-amber-800 shadow-sm backdrop-blur transition-colors hover:bg-amber-500/25 dark:text-amber-200 sm:max-w-[260px]"
							: "pointer-events-auto inline-flex max-w-[calc(100vw-68px)] items-center gap-1.5 rounded-full border border-border bg-card/90 px-3 py-1 text-xs font-medium text-foreground shadow-sm backdrop-blur transition-colors hover:bg-accent sm:max-w-[260px]"
					}
				>
					{courseSpec ? (
						<NotionIconBadge
							icon={courseSpec.icon}
							tone={inReminderWindow ? "amber" : courseSpec.tone}
							size="xs"
							strokeWidth={1.5}
						/>
					) : null}
					<span data-lhzh-skip="" className="truncate">{next.exam.title}</span>
					<span
						className={
							inReminderWindow
								? "shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
								: "shrink-0 font-mono text-[11px] opacity-85"
						}
					>
						{inReminderWindow ? countdownText : `· ${countdownText}`}
					</span>
				</button>
			)}
		</div>
	);
}
