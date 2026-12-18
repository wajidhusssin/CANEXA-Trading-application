import React, { useState } from 'react';
import { BookOpen, Compass, Search, Sparkles } from 'lucide-react';
import type { DailyBiasReport, InstrumentSpec, KnowledgeItem } from '../types/cabnexa';

interface IntelligenceViewProps {
  instruments: InstrumentSpec[];
  reports: DailyBiasReport[];
  onGenerateBias: (instrumentId: string, sessionWindow: string) => Promise<void>;
}

export const MarketIntelligenceView: React.FC<IntelligenceViewProps> = ({
  instruments,
  reports,
  onGenerateBias,
}) => {
  const [instrumentId, setInstrumentId] = useState(instruments[0]?.id ?? 'inst-gold');
  const [sessionWindow, setSessionWindow] = useState('London / New York Overlap');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await onGenerateBias(instrumentId, sessionWindow);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate daily bias.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          Daily Market Bias & Intelligence Centre
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Generates structured scenario-based narratives with explicit evidence, invalidation, freshness, and missing inputs. Past forecasts are preserved for evaluation.
        </p>
      </div>

      <form
        onSubmit={handleGenerate}
        className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-wrap items-end gap-3 text-xs"
      >
        <label className="space-y-1 flex-1 min-w-[180px]">
          <span className="text-slate-600 dark:text-slate-400">Instrument</span>
          <select
            value={instrumentId}
            onChange={(e) => setInstrumentId(e.target.value)}
            className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white"
          >
            {instruments
              .filter((i) => i.status === 'Active')
              .map((i) => (
                <option key={i.id} value={i.id}>
                  {i.requestedLabel} ({i.brokerSymbol})
                </option>
              ))}
          </select>
        </label>

        <label className="space-y-1 flex-1 min-w-[200px]">
          <span className="text-slate-600 dark:text-slate-400">Session Window</span>
          <select
            value={sessionWindow}
            onChange={(e) => setSessionWindow(e.target.value)}
            className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white"
          >
            <option value="Pre-London Session">Pre-London Session</option>
            <option value="London / New York Overlap">London / New York Overlap</option>
            <option value="New York Close / Asian Open">New York Close / Asian Open</option>
            <option value="24/7 Crypto Weekend Assessment">24/7 Crypto Weekend Assessment</option>
          </select>
        </label>

        <button
          type="submit"
          disabled={loading}
          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md font-semibold hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
        >
          <Compass className="w-3.5 h-3.5" />
          <span>{loading ? 'Analyzing H1 Structure...' : 'Generate Daily Bias'}</span>
        </button>
      </form>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="space-y-4">
        {reports.map((r) => (
          <article
            key={r.id}
            className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-3">
                <span className="text-sm font-semibold text-slate-900 dark:text-white">
                  {r.symbol} — {r.bias}
                </span>
                <span className="font-mono text-slate-500">{r.sessionWindow}</span>
              </div>
              <div className="font-mono text-slate-500 dark:text-slate-400">
                {new Date(r.createdAt).toLocaleString()} · {r.dataFreshness} · {r.sourceModel}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 leading-relaxed">
              <div className="space-y-2">
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Observable Evidence</div>
                  <p className="text-slate-700 dark:text-slate-300 mt-0.5">{r.evidence}</p>
                </div>
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Primary Scenario</div>
                  <p className="text-slate-700 dark:text-slate-300 mt-0.5">{r.primaryScenario}</p>
                </div>
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Alternative Scenario</div>
                  <p className="text-slate-700 dark:text-slate-300 mt-0.5">{r.alternativeScenario}</p>
                </div>
              </div>

              <div className="space-y-2">
                <div>
                  <div className="font-semibold text-red-600 dark:text-red-400">Invalidation</div>
                  <p className="text-slate-700 dark:text-slate-300 mt-0.5">{r.invalidation}</p>
                </div>
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">CAB Implications</div>
                  <p className="text-slate-700 dark:text-slate-300 mt-0.5">{r.cabImplications}</p>
                </div>
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Key Levels</div>
                  <ul className="mt-0.5 font-mono text-slate-600 dark:text-slate-300 space-y-0.5">
                    {r.keyLevels.map((lvl, idx) => (
                      <li key={idx}>• {lvl}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap justify-between gap-2 text-[11px] font-mono text-slate-500">
              <span>Confidence: {r.confidenceLabel}</span>
              <span>Missing Inputs: {r.missingInputs}</span>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
};

interface LearningCentreViewProps {
  knowledgeLibrary: KnowledgeItem[];
  onIngestSource: (payload: {
    sourceType: KnowledgeItem['sourceType'];
    title: string;
    authorOrCreator: string;
    sourceUrlOrRef: string;
    content: string;
  }) => Promise<void>;
}

export const LearningCentreView: React.FC<LearningCentreViewProps> = ({
  knowledgeLibrary,
  onIngestSource,
}) => {
  const [search, setSearch] = useState('');
  const [sourceType, setSourceType] = useState<KnowledgeItem['sourceType']>('Owner Notes');
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filtered = knowledgeLibrary.filter((item) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.authorOrCreator.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.concepts.some((c) => c.toLowerCase().includes(q))
    );
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await onIngestSource({
        sourceType,
        title,
        authorOrCreator: author,
        sourceUrlOrRef: sourceRef,
        content,
      });
      setTitle('');
      setAuthor('');
      setSourceRef('');
      setContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ingestion failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          AI Learning Centre & Source-Traceable Knowledge Memory
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Extracts concepts and provisional rule candidates from owner-supplied notes, licensed excerpts, and accessible transcripts without modifying live strategy rules.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Ingestion Form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-5 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3 text-xs h-fit"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Ingest Learning Source
            </h2>
            <Sparkles className="w-4 h-4 text-slate-400" />
          </div>

          {error && (
            <div className="p-2.5 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">Source Type</span>
            <select
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as KnowledgeItem['sourceType'])}
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            >
              <option value="Owner Notes">Owner Notes</option>
              <option value="YouTube Transcript">YouTube Transcript / Captions</option>
              <option value="Book Excerpt">Licensed Book Excerpt</option>
              <option value="Article / Paper">Trading Article / Research Paper</option>
              <option value="Trade Outcome">Trade Outcome Review</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">Source Title</span>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. VSA Selling Climax Lesson 3 Notes"
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Author / Creator</span>
              <input
                type="text"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="Author or channel"
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-600 dark:text-slate-400">URL / Page Ref</span>
              <input
                type="text"
                value={sourceRef}
                onChange={(e) => setSourceRef(e.target.value)}
                placeholder="URL or p. 42-45"
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">
              Owner-Supplied Excerpt / Transcript / Notes
            </span>
            <textarea
              required
              rows={6}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste owner notes, accessible video transcript, or licensed excerpt..."
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 leading-relaxed"
            />
          </label>

          <button
            type="submit"
            disabled={loading}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="w-full py-2 px-3 rounded-md font-semibold hover:opacity-90 disabled:opacity-50"
          >
            {loading ? 'Extracting Concepts & Provenance...' : 'Extract & Store in Knowledge Memory'}
          </button>
        </form>

        {/* Knowledge Library Search & List */}
        <div className="lg:col-span-7 space-y-4">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search knowledge library by title, author, or concept..."
              className="w-full pl-9 pr-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] text-xs"
            />
          </div>

          <div className="space-y-3">
            {filtered.map((item) => (
              <div
                key={item.id}
                className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                    <BookOpen className="w-3.5 h-3.5 text-slate-400" />
                    <span>{item.title}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {item.sourceType} · {item.authorOrCreator}
                  </span>
                </div>

                <div className="text-[11px] font-mono text-amber-700 dark:text-amber-300">
                  Provenance: {item.accessDisclosure} ({item.sourceUrlOrRef})
                </div>

                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  {item.summary}
                </p>

                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Concepts: {item.concepts.join(' · ')}
                </div>

                {item.ruleCandidates.length > 0 && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1">
                    <div className="font-medium text-slate-900 dark:text-white">
                      Extracted Rule Candidates
                    </div>
                    {item.ruleCandidates.map((rc, idx) => (
                      <div key={idx} className="flex items-start justify-between gap-3">
                        <span className="text-slate-600 dark:text-slate-300">• {rc.claim}</span>
                        <span className="font-mono font-semibold text-amber-600 dark:text-amber-400 shrink-0">
                          {rc.tag}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
