import { Component, type ReactNode } from "react";
import { Button } from "./ui/button";

/** Shows a recoverable message when rendering fails, instead of a blank page. */
export class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <main
        role="alert"
        data-testid="app-error"
        className="mx-auto flex min-h-screen max-w-lg flex-col items-start justify-center gap-3 p-6 text-sm text-foreground"
      >
        <h1 className="text-base font-medium">
          Roughdraft could not show this page
        </h1>
        <p className="text-muted-foreground">
          Your Markdown file was not changed by this error. After a reload, the
          editor offers any draft it stored before the error.
        </p>
        <pre className="max-w-full overflow-x-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
          {error.message}
        </pre>
        <Button
          size="lg"
          data-testid="app-error-reload"
          onClick={() => window.location.reload()}
        >
          Reload
        </Button>
      </main>
    );
  }
}
