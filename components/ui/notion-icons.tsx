import * as React from "react";
import {
	AlertCircle,
	Atom,
	BookOpen,
	Brain,
	ClipboardList,
	Clock,
	Dna,
	FileImage,
	FileText,
	FlaskConical,
	HeartPulse,
	Landmark,
	Languages,
	Microscope,
	NotebookPen,
	Presentation,
	Scale,
	Sigma,
	Stethoscope,
	Terminal,
	type LucideIcon,
} from "lucide-react";

export type NotionTone = "slate" | "blue" | "emerald" | "amber" | "violet" | "rose";
export type NotionIconSize = "xs" | "sm" | "md";

export interface NotionIconSpec {
	icon: LucideIcon;
	tone: NotionTone;
}

const TONE_CLASSES: Record<NotionTone, string> = {
	slate: "bg-slate-500/12 text-slate-600 dark:bg-slate-400/15 dark:text-slate-300",
	blue: "bg-blue-500/12 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300",
	emerald: "bg-emerald-500/12 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-300",
	amber: "bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-300",
	violet: "bg-violet-500/12 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300",
	rose: "bg-rose-500/12 text-rose-600 dark:bg-rose-400/15 dark:text-rose-300",
};

const BADGE_SIZE_CLASSES: Record<NotionIconSize, string> = {
	xs: "h-5 w-5 rounded-md",
	sm: "h-6 w-6 rounded-md",
	md: "h-8 w-8 rounded-lg",
};

const ICON_SIZE_CLASSES: Record<NotionIconSize, string> = {
	xs: "h-3 w-3",
	sm: "h-3.5 w-3.5",
	md: "h-4 w-4",
};

const BUTTON_SIZE_CLASSES: Record<NotionIconSize, string> = {
	xs: "h-6 px-1.5 text-[11px] rounded-md",
	sm: "h-7 px-2 text-xs rounded-lg",
	md: "h-8 px-2.5 text-xs rounded-lg",
};

function cx(...parts: Array<string | false | null | undefined>): string {
	return parts.filter(Boolean).join(" ");
}

export interface NotionIconBadgeProps {
	icon: LucideIcon;
	tone?: NotionTone;
	size?: NotionIconSize;
	strokeWidth?: number;
	className?: string;
	iconClassName?: string;
	"aria-hidden"?: boolean;
}

export function NotionIconBadge({
	icon: Icon,
	tone = "slate",
	size = "sm",
	strokeWidth = 1.6,
	className,
	iconClassName,
	"aria-hidden": ariaHidden = true,
}: NotionIconBadgeProps) {
	return (
		<span
			aria-hidden={ariaHidden}
			className={cx(
				"inline-flex shrink-0 items-center justify-center",
				BADGE_SIZE_CLASSES[size],
				TONE_CLASSES[tone],
				className,
			)}
		>
			<Icon
				strokeWidth={strokeWidth}
				className={cx(ICON_SIZE_CLASSES[size], iconClassName)}
			/>
		</span>
	);
}

export function getCourseNotionIcon(courseName: string): NotionIconSpec {
	const name = courseName.trim().toLowerCase();
	if (!name) {
		return { icon: BookOpen, tone: "slate" };
	}

	if (/(细胞|显微|cell|micro)/.test(name)) {
		return { icon: Microscope, tone: "emerald" };
	}
	if (/(生物|遗传|基因|dna|genetics|biology|bio)/.test(name)) {
		return { icon: Dna, tone: "emerald" };
	}
	if (/(神经|脑|neuro|brain)/.test(name)) {
		return { icon: Brain, tone: "rose" };
	}
	if (/(医学|临床|诊断|med|clinical|clinic)/.test(name)) {
		return { icon: Stethoscope, tone: "rose" };
	}
	if (/(解剖|生理|药理|病理|护理|anatomy|physiology|pharma|cardio)/.test(name)) {
		return { icon: HeartPulse, tone: "rose" };
	}
	if (/(化学|生化|有机|无机|chem|biochem)/.test(name)) {
		return { icon: FlaskConical, tone: "violet" };
	}
	if (/(数学|高数|统计|概率|微积分|线代|math|calculus|stat|algebra)/.test(name)) {
		return { icon: Sigma, tone: "blue" };
	}
	if (/(物理|力学|电磁|光学|量子|physics|mechanics|quantum)/.test(name)) {
		return { icon: Atom, tone: "amber" };
	}
	if (/(计算机|编程|算法|软件|数据结构|code|program|algorithm|cs\b)/.test(name)) {
		return { icon: Terminal, tone: "slate" };
	}
	if (/(英语|外语|日语|法语|德语|语言|english|language)/.test(name)) {
		return { icon: Languages, tone: "blue" };
	}
	if (/(法学|法律|宪法|民法|刑法|law|legal)/.test(name)) {
		return { icon: Scale, tone: "amber" };
	}
	if (/(历史|政治|思政|马原|史纲|history|politics)/.test(name)) {
		return { icon: Landmark, tone: "amber" };
	}

	return { icon: BookOpen, tone: "slate" };
}

export interface DocNotionIconMeta {
	fileName?: string;
	mimeType?: string;
	parseStatus?: string;
	hasFigures?: boolean;
}

export function getDocNotionIcon(meta: DocNotionIconMeta): NotionIconSpec {
	const status = (meta.parseStatus ?? "").trim().toLowerCase();
	if (status === "error" || status === "failed") {
		return { icon: AlertCircle, tone: "rose" };
	}
	if (status === "parsing" || status === "processing" || status === "pending") {
		return { icon: Clock, tone: "amber" };
	}

	const fileName = (meta.fileName ?? "").trim().toLowerCase();
	const mime = (meta.mimeType ?? "").trim().toLowerCase();
	const combined = `${fileName} ${mime}`;

	if (/(题库|试卷|习题|quiz|exam|test)/.test(combined)) {
		return { icon: ClipboardList, tone: "violet" };
	}
	if (/(\.pptx?$|课件|slides|presentation|powerpoint)/.test(combined)) {
		return { icon: Presentation, tone: "amber" };
	}
	if (/(\.pdf$|application\/pdf)/.test(combined)) {
		return meta.hasFigures
			? { icon: FileImage, tone: "blue" }
			: { icon: FileText, tone: "rose" };
	}
	if (/(\.md$|\.markdown$|text\/markdown|笔记|note)/.test(combined)) {
		return { icon: NotebookPen, tone: "emerald" };
	}

	return { icon: FileText, tone: "slate" };
}

export interface NotionIconButtonProps
	extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
	icon: LucideIcon;
	label?: string;
	title?: string;
	tone?: NotionTone | "ghost";
	size?: NotionIconSize;
	active?: boolean;
	strokeWidth?: number;
	iconClassName?: string;
}

export function NotionIconButton({
	icon: Icon,
	label,
	title,
	tone = "ghost",
	size = "sm",
	active = false,
	strokeWidth = 1.6,
	className,
	iconClassName,
	type = "button",
	"aria-label": ariaLabel,
	...rest
}: NotionIconButtonProps) {
	const resolvedTitle = title ?? label;
	const resolvedAriaLabel = ariaLabel ?? label ?? title;

	return (
		<button
			type={type}
			title={resolvedTitle}
			aria-label={resolvedAriaLabel}
			className={cx(
				"inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 font-medium transition-colors duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
				BUTTON_SIZE_CLASSES[size],
				tone === "ghost"
					? active
						? "bg-foreground/10 text-foreground"
						: "text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
					: cx(TONE_CLASSES[tone], "hover:opacity-90"),
				className,
			)}
			{...rest}
		>
			<Icon
				strokeWidth={strokeWidth}
				className={cx(ICON_SIZE_CLASSES[size], "shrink-0", iconClassName)}
			/>
			{label ? <span className="whitespace-nowrap">{label}</span> : null}
		</button>
	);
}
