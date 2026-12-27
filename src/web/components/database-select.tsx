import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useQuery } from "@/hooks/use-query";
import { DATABASE_NAMES_QUERY, type Database, type Page } from "@/lib/api";

/** Value that stands for all databases in a filter. */
export const ALL_DATABASES = "all";

/**
 * Selects a database by name. Large fleets get an additional field to search for it.
 *
 * @param props - Selected UUID and its change handler. `id` links an external label, and
 * `includeAll` adds an option with the value {@link ALL_DATABASES}.
 * @returns The select, with a search field if not all databases fit into the list.
 */
export function DatabaseSelect({
  id,
  value,
  onChange,
  includeAll = false,
}: {
  id?: string;
  value: string;
  onChange: (uuid: string) => void;
  includeAll?: boolean;
}) {
  const [search, setSearch] = useState("");
  const { data, error } = useQuery<{ databases: Page<Pick<Database, "uuid" | "name">> }>(
    DATABASE_NAMES_QUERY,
    { search: useDebouncedValue(search) },
  );
  const { items = [], totalCount = 0 } = data?.databases ?? {};
  return (
    <div className="flex flex-col gap-2">
      {(totalCount > items.length || search !== "") && (
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Find database..."
          aria-label="Find database"
        />
      )}
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full" aria-label={id ? undefined : "Database"}>
          <SelectValue placeholder={error ? "Databases unavailable" : "Select a database"} />
        </SelectTrigger>
        <SelectContent>
          {includeAll && <SelectItem value={ALL_DATABASES}>All databases</SelectItem>}
          {items.map(({ uuid, name }) => (
            <SelectItem key={uuid} value={uuid}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
