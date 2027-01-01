"use client";
import { useRef } from "react";

/** A submit button that asks first, in the main app's dialog style. The form still works as a plain POST to its server action. */
export function ConfirmButton({ message, className = "", children }: { message: string; className?: string; children: React.ReactNode }) {
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = () => {
    dialog.current?.close(); // first: the browser can't point at a missing field behind an open dialog
    button.current?.form?.requestSubmit(button.current);
  };
  return (
    <>
      <button ref={button} type="submit" className={className} onClick={(e) => { e.preventDefault(); dialog.current?.showModal(); }}>
        {children}
      </button>
      <dialog ref={dialog} aria-label="Please confirm" className="dialog">
        <div className="p-5">
          <h2 className="text-base font-semibold">Are you sure?</h2>
          <p className="mt-2 text-sm leading-relaxed break-words text-muted">{message}</p>
        </div>
        <div className="flex flex-col-reverse gap-2 border-t border-line p-4 sm:flex-row sm:justify-end">
          <button type="button" className="btn justify-center" onClick={() => dialog.current?.close()} autoFocus>Go back</button>
          <button type="button" className={`justify-center ${className.includes("btn-danger") ? "btn border-red bg-red text-panel hover:bg-red/90" : "btn-primary"}`} onClick={confirm}>
            {children}
          </button>
        </div>
      </dialog>
    </>
  );
}
