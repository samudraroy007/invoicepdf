"use client";
import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { EmptyState } from "@/components/ui";

/** Shown when a workspace page fails to load. Deliberately generic: no error text, paths or stack traces. */
export default function AppError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="card mx-auto max-w-xl">
      <EmptyState
        icon={CircleAlert}
        title="This page couldn't be loaded"
        action={<><button type="button" className="btn-primary" onClick={() => retry()}>Try again</button><Link href="/app" className="btn">Go to overview</Link></>}
      >
        Something went wrong on our side. Your documents are not affected. Try again, and if it keeps happening, reload the page.
      </EmptyState>
    </div>
  );
}
