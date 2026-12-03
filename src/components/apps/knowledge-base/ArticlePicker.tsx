"use client";

import { useEffect, useState } from "react";
import { Search } from "lucide-react";

interface ArticleOption {
  id: string;
  articleId: string;
  title: string;
  category: string;
}

export default function ArticlePicker({ onSelect, placeholder = "Search knowledge base articles…" }: { onSelect: (articleId: string, title: string) => void; placeholder?: string }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ArticleOption[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!query.trim()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset when query clears
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      const res = await fetch(`/api/articles?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (res.ok) setResults(data.articles.slice(0, 8));
    }, 200);
    return () => clearTimeout(t);
  }, [query]);

  return (
    <div className="relative">
      <div className="flex h-8 items-center gap-2 rounded border border-slate-300 px-2">
        <Search size={13} className="text-slate-400" />
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder={placeholder}
          className="w-full text-xs outline-none"
        />
      </div>
      {open && results.length > 0 && (
        <div className="absolute z-50 mt-1 w-full rounded border border-slate-200 bg-white shadow-lg">
          {results.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                onSelect(a.id, a.title);
                setQuery(a.title);
                setOpen(false);
              }}
              className="flex w-full flex-col items-start px-2 py-1.5 text-left text-xs hover:bg-blue-50"
            >
              <span className="font-medium text-slate-800">
                {a.articleId}: {a.title}
              </span>
              <span className="text-slate-500">{a.category}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
