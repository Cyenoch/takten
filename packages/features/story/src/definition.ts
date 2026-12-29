/** A reference to a completed step, optionally requiring a particular ending. */
export interface Requirement {
  readonly id: string;
  readonly outcome?: string;
}

export interface Gate<Rule> {
  readonly after?: readonly Requirement[];
  readonly when?: Rule;
}

export type Choice<Rule, Action, Page extends string = string> = Gate<Rule> & {
  readonly label: string;
} & (
    | { readonly next: Page; readonly end?: never; readonly leave?: never; readonly action?: never }
    | {
        readonly next?: never;
        readonly end: string;
        readonly leave?: never;
        readonly action?: Action;
      }
    | { readonly next?: never; readonly end?: never; readonly leave: true; readonly action?: never }
  );

export type Line = readonly [speaker: string, text: string];

export interface Page<Rule, Action, Key extends string = string> {
  readonly lines: readonly Line[];
  readonly choices: readonly Choice<Rule, Action, Key>[];
}

export interface Step<Anchor extends string, Rule, Action> extends Gate<Rule> {
  readonly id: string;
  readonly title: string;
  readonly at: readonly Anchor[];
  readonly pages: Readonly<Record<string, Page<Rule, Action>>>;
}

type Endings<T extends Step<string, unknown, unknown>> = Extract<
  T["pages"][keyof T["pages"]]["choices"][number],
  { readonly end: string }
>["end"];

/** Pass a step itself to accept any outcome. Use this helper to select one. */
export function ended<const T extends Step<string, unknown, unknown>>(
  step: T,
  outcome: NoInfer<Endings<T>>,
): Requirement {
  return { id: step.id, outcome };
}

/** Bind a game's location names, external rules and transaction type once. */
export function defineStep<Anchor extends string, Rule = never, Action = never>() {
  return <
    const Id extends string,
    const Pages extends Readonly<Record<string, Page<Rule, Action>>>,
  >(
    id: Id,
    step: Omit<Step<Anchor, Rule, Action>, "id" | "pages"> & {
      readonly pages: Pages & { readonly start: Page<Rule, Action> } & Readonly<
          Record<string, Page<Rule, Action, NoInfer<keyof Pages & string>>>
        >;
    },
  ): Omit<Step<Anchor, Rule, Action>, "id" | "pages"> & {
    readonly id: Id;
    readonly pages: Pages;
  } => ({ ...step, id });
}
