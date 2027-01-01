"use client";
import { usePathname } from "next/navigation";

// Also the layout's fallback while the session is checked. Only the overview gets the dashboard-shaped skeleton;
// other /app pages (which inherit this file) get a plain title-and-rows one.
export default function Loading() {
  if (usePathname() !== "/app")
    return (
      <div className="space-y-5 motion-safe:animate-pulse" role="status">
        <span className="sr-only">Loading</span>
        <B className="h-8 w-44" />
        <B className="h-5 w-72 max-w-full" />
        <div className="card divide-y divide-line">
          {Array.from({ length: 7 }, (_, i) => <div key={i} className="flex items-center gap-4 p-4"><B className="h-5 w-1/3" /><B className="h-5 w-1/5" /><B className="ml-auto h-5 w-16" /></div>)}
        </div>
      </div>
    );
  return <DashboardSkeleton />;
}

/** Bone: a grey placeholder bar. Sizes mirror the line heights of the real text it stands in for. */
const B = ({ className = "", style }: { className?: string; style?: React.CSSProperties }) => <div className={`rounded-md bg-line ${className}`} style={style} />;

/** Same grid, cards and heights as app/app/page.tsx, so nothing jumps when the real dashboard arrives. */
function DashboardSkeleton() {
  return (
    <div className="space-y-6 motion-safe:animate-pulse" role="status" aria-live="polite">
      <span className="sr-only">Loading dashboard</span>
      <div aria-hidden className="contents">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0">
            <B className="h-8 w-36" />
            <B className="mt-1 h-5 w-72 max-w-full" />
          </div>
          <div className="ml-auto flex gap-2">
            <B className="h-9 w-44 rounded-lg" />
            <B className="h-9 w-40 rounded-lg" />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="card p-4">
              <B className="h-5 w-28 max-w-full" />
              <B className="mt-1 h-8 w-12" />
              <B className="h-4 w-20" />
            </div>
          ))}
        </div>
        <B className="-mt-3 h-4 w-80 max-w-full" />

        <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
          <div className="card grid gap-4 p-4 lg:grid-cols-[1fr_220px]">
            <div className="min-w-0">
              <div className="mb-4 flex items-center justify-between">
                <B className="h-6 w-40" />
                <B className="h-6 w-28" />
              </div>
              <div className="flex h-56 items-end gap-2 pl-14">
                {[45, 70, 35, 85, 55, 65].map((h, i) => (
                  <div key={i} className="flex flex-1 items-end justify-center gap-1">
                    <B className="w-1/4 max-w-5 rounded-b-none" style={{ height: `${h}%` }} />
                    <B className="w-1/4 max-w-5 rounded-b-none" style={{ height: `${h / 4}%` }} />
                  </div>
                ))}
              </div>
              <B className="mt-2 ml-14 h-4" />
            </div>
            <div className="flex flex-col gap-3">
              <div className="rounded-xl bg-side p-4">
                <B className="h-5 w-24" />
                <B className="mt-1 h-8 w-32" />
                <B className="mt-2 h-4 w-40 max-w-full" />
              </div>
              <div className="space-y-2 rounded-xl bg-side p-4">
                {[24, 12, 36].map((w) => <B key={w} className="h-4" style={{ width: `${w * 4}px` }} />)}
              </div>
            </div>
          </div>
          <div className="card">
            <div className="border-b border-line p-4"><B className="h-6 w-32" /></div>
            <ul className="divide-y divide-line">
              {Array.from({ length: 6 }, (_, i) => (
                <li key={i} className="flex items-start gap-3 px-4 py-3">
                  <B className="mt-0.5 size-4 shrink-0 rounded-full" />
                  <div className="min-w-0 flex-1">
                    <B className="h-5 w-4/5" />
                    <B className="mt-0.5 h-4 w-32" />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="card">
          <div className="flex items-center gap-2 border-b border-line p-4">
            <B className="h-6 w-36" />
            <div className="ml-auto flex gap-2">
              <B className="h-9 w-24 rounded-lg" />
              <B className="h-9 w-24 rounded-lg" />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line">
                  {Array.from({ length: 6 }, (_, i) => <th key={i} className="px-4 py-2.5"><B className={`h-4 w-16 ${i === 5 ? "ml-auto" : ""}`} /></th>)}
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: 6 }, (_, r) => (
                  <tr key={r} className="border-b border-line last:border-0">
                    {["w-32", "w-20", "w-24", "w-20 rounded-full", "w-36", "w-20 ml-auto"].map((w, c) => (
                      <td key={c} className="px-4 py-3"><B className={`h-5 ${w}`} /></td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
