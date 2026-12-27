import { X } from "lucide-react";
import { useI18n } from "@/i18n";

export function ChoiceFilter({ label, all, options, values, onChange }: {
  label: string;
  all: string;
  options: { value: string; label: string }[];
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const { t } = useI18n();
  const selected = options.filter(option => values.includes(option.value));
  function toggle(value: string) {
    onChange(values.includes(value) ? values.filter(item => item !== value) : [...values, value]);
  }
  return (
    <div className="min-w-0 max-w-full space-y-1">
      <select aria-label={label} className="rk-control h-8 w-full max-w-64 px-2 text-sm"
        value={values.at(-1) ?? "all"}
        onChange={event => event.target.value === "all" ? onChange([]) : toggle(event.target.value)}>
        <option value="all">{all}</option>
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {selected.length > 0 && (
        <div className="flex max-w-64 flex-wrap gap-1">
          {selected.map(option => (
            <button key={option.value} type="button" className="rk-filter-pill min-w-0 max-w-full"
              data-active="true" onClick={() => toggle(option.value)}>
              <span className="sr-only">{t("Clear filter")} · </span>
              <span className="truncate">{option.label}</span><X aria-hidden className="size-3 shrink-0" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
