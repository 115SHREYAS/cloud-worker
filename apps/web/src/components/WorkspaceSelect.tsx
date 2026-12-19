"use client";

import { useCallback, useState, type ReactNode } from "react";
import { Select } from "@base-ui/react/select";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, Search } from "lucide-react";

interface Choice<Value extends string> {
  value: Value;
  label: string;
  icon?: ReactNode;
  badge?: string;
}

interface WorkspaceSelectProps<Value extends string> {
  label: string;
  value: Value | null;
  choices: Choice<Value>[];
  onChange: (value: Value) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  search?: string;
  footer?: ReactNode;
}

export function WorkspaceSelect<Value extends string>({
  label, value, choices, onChange, placeholder, disabled, className = "", search, footer,
}: WorkspaceSelectProps<Value>) {
  const selected = choices.find((choice) => choice.value === value);
  // Native modal dialogs make the rest of the document inert, including body portals.
  // Outside dialogs, undefined selects the body. Explicit null defers mounting the popup.
  const [dialog, setDialog] = useState<HTMLDialogElement>();
  const attach = useCallback((element: HTMLElement | null) => {
    if (element) setDialog(element.closest("dialog") ?? undefined);
  }, []);
  const trigger = {
    ref: attach,
    className: `cw-picker ${className}`,
    "aria-label": label,
    title: selected?.label ?? placeholder,
    children: (
      <>
        {selected?.icon}
        <span className="cw-picker-label truncate">{selected?.label ?? placeholder}</span>
        {selected?.badge && <span className="cw-picker-badge hidden sm:block">{selected.badge}</span>}
        <ChevronDown aria-hidden="true" size={14} className="cw-picker-chevron shrink-0 text-zinc-400" />
      </>
    ),
  };
  const position = { align: "start", sideOffset: 6, collisionPadding: 10, className: "z-50" } as const;
  const check = <Check size={14} aria-hidden="true" className="text-accent" />;

  if (search) {
    return (
      <Combobox.Root items={choices} value={selected ?? null} disabled={disabled} autoHighlight
        isItemEqualToValue={(a, b) => a.value === b.value}
        onValueChange={(choice) => { if (choice) onChange(choice.value); }}>
        <Combobox.Trigger {...trigger} />
        <Combobox.Portal container={dialog}>
          <Combobox.Positioner {...position}>
            <Combobox.Popup className="cw-picker-popup">
              <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                <Search size={14} aria-hidden="true" className="shrink-0 text-zinc-400" />
                <Combobox.Input aria-label={search} placeholder={search}
                  className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-zinc-500 sm:text-sm" />
              </div>
              <Combobox.Empty className="px-3 text-zinc-400 not-empty:py-3">No matches</Combobox.Empty>
              <Combobox.List className="cw-picker-list">
                {(choice: Choice<Value>) => (
                  <Combobox.Item key={choice.value} value={choice} className="cw-picker-option">
                    {choice.icon}
                    <span className="min-w-0 flex-1 wrap-anywhere">{choice.label}</span>
                    {choice.badge && <span className="cw-picker-badge">{choice.badge}</span>}
                    <Combobox.ItemIndicator>{check}</Combobox.ItemIndicator>
                  </Combobox.Item>
                )}
              </Combobox.List>
              {footer}
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    );
  }

  return (
    <Select.Root<Value> items={choices} value={value} disabled={disabled}
      onValueChange={(next) => { if (next !== null) onChange(next); }}>
      <Select.Trigger {...trigger} />
      <Select.Portal container={dialog}>
        <Select.Positioner {...position} alignItemWithTrigger={false}>
          <Select.Popup className="cw-picker-popup">
            <Select.List className="cw-picker-list">
              {choices.map((choice) => (
                <Select.Item key={choice.value} value={choice.value} className="cw-picker-option">
                  {choice.icon}
                  <Select.ItemText className="min-w-0 flex-1 wrap-anywhere">{choice.label}</Select.ItemText>
                  {choice.badge && <span className="cw-picker-badge">{choice.badge}</span>}
                  <Select.ItemIndicator>{check}</Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}
