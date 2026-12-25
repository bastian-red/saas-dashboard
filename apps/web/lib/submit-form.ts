import { startTransition, type FormEvent } from 'react';

/**
 * An `onSubmit` that runs a form action without clearing the form.
 *
 * React 19 resets a form's uncontrolled fields once its `action` finishes, and it
 * cannot tell a saved form from one that came back with an error. Somebody who
 * mistyped a password would have to type their email again. Preventing the default
 * and running the action in a transition skips the reset, and `pending` still
 * reports it.
 *
 * Use it next to `action={formAction}`, not instead of it: `action` is what submits
 * the form before the page has hydrated.
 */
export function keepFields(formAction: (data: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The submitter carries the pressed button's own name and value, as a plain POST does.
    const { submitter } = event.nativeEvent as SubmitEvent;
    const data = new FormData(event.currentTarget, submitter);
    startTransition(() => formAction(data));
  };
}
