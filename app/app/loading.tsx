import { LoaderCircle } from "lucide-react";

export default function Loading() {
  return (
    <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted" role="status">
      <LoaderCircle className="size-5 animate-spin text-violet" aria-hidden /> Loading…
    </div>
  );
}
