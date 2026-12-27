import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import spec from "../../../SPEC.md?raw";

const REMARK_PLUGINS = [remarkGfm];

// Only `children` is passed on: react-markdown also provides the syntax tree node as a prop, which
// would end up as an attribute in the DOM.
const COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="text-2xl font-semibold tracking-tight">{children}</h1>,
  h2: ({ children }) => (
    <h2 className="mt-6 border-b pb-2 text-xl font-semibold tracking-tight">{children}</h2>
  ),
  h3: ({ children }) => <h3 className="mt-2 text-base font-semibold">{children}</h3>,
  ul: ({ children }) => <ul className="list-disc space-y-2 pl-6">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal space-y-2 pl-6">{children}</ol>,
  li: ({ children }) => <li className="space-y-2">{children}</li>,
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 text-xs [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-xs">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] wrap-break-word">
      {children}
    </code>
  ),
  table: ({ children }) => <Table>{children}</Table>,
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children }) => <TableHead>{children}</TableHead>,
  td: ({ children }) => (
    <TableCell className="min-w-32 align-top whitespace-normal">{children}</TableCell>
  ),
};

/**
 * Guide for application developers, rendered from `SPEC.md` in the repository root.
 *
 * The file is bundled at build time, so changes to it appear after the next build.
 *
 * @returns The page at `/dashboard/docs`.
 */
export function DocsPage() {
  return (
    <article className="flex w-full max-w-3xl flex-col gap-4 text-sm leading-6">
      <Markdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
        {spec}
      </Markdown>
    </article>
  );
}
