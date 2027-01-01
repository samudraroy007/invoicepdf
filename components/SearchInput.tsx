"use client";
import { useEffect, useRef, type ComponentProps } from "react";

/** A search box that submits its form shortly after typing stops (Enter and the form's button still work without JS). */
export function SearchInput({ value, ...props }: Omit<ComponentProps<"input">, "value"> & { value: string }) {
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Show a search changed elsewhere ("Clear", Back), but never overwrite what is being typed.
  useEffect(() => {
    if (input.current && input.current !== document.activeElement) input.current.value = value;
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <input
      {...props}
      ref={input}
      defaultValue={value}
      onChange={() => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => input.current?.form?.requestSubmit(), 300);
      }}
    />
  );
}
