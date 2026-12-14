import { Suspense } from "react";
import { QdvlStudyView } from "@/components/library/qdvl-study-view";

export default function LibraryStudyPage() {
	return (
		<Suspense
			fallback={
				<div className="flex h-full min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground">
					正在加载按题看图学工作台…
				</div>
			}
		>
			<QdvlStudyView />
		</Suspense>
	);
}
