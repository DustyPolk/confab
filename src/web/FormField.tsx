/** One labelled input of a form, with what is wrong about it underneath. */
export function FormField({
  id,
  label,
  value,
  error,
  hint,
  onChange,
  ...input
}: {
  id: string;
  label: string;
  value: string;
  error: string | undefined;
  /** Shown while there is no error. */
  hint?: string;
  onChange: (value: string) => void;
} & Pick<
  React.ComponentProps<"input">,
  "type" | "autoComplete" | "autoCapitalize" | "inputMode" | "maxLength" | "readOnly"
>): React.JSX.Element {
  const describedBy =
    error !== undefined ? `${id}-error` : hint !== undefined ? `${id}-hint` : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        autoCapitalize="none"
        {...input}
        id={id}
        value={value}
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={error !== undefined ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {error !== undefined ? (
        <p className="field-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : hint !== undefined ? (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
