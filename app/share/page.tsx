import { AndroidShareRouter } from "@/components/android-share-router";

export const dynamic = "force-dynamic";

export default async function SharePage({
	searchParams,
}: {
	searchParams: Promise<{ id?: string | string[] }>;
}) {
	const params = await searchParams;
	const rawId = params?.id;
	const shareId = typeof rawId === "string" ? rawId.trim() : Array.isArray(rawId) ? (rawId[0] ?? "").trim() : "";
	return <AndroidShareRouter initialShareId={shareId} />;
}
