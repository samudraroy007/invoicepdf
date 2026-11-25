"use client";
import type { ComponentProps } from "react";

/** A <select> that submits its form as soon as the choice changes (the form's button still works without JS). */
export function AutoSubmitSelect(props: ComponentProps<"select">) {
  return <select {...props} onChange={(e) => e.currentTarget.form?.requestSubmit()} />;
}
