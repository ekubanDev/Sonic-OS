export interface AnalysisRow {
  id: string; media_asset_version_id: string; output_id: string | null; purpose: 'source' | 'processed'; analyzer: string; analyzer_version: string;
  container: string | null; codec: string | null; duration_ms: string | null; sample_rate: number | null; channels: number | null; bit_depth: number | null;
  integrated_lufs: string | null; loudness_range_lu: string | null; true_peak_dbtp: string | null; sample_peak_dbfs: string | null; clipped_samples: string | null;
  silence_leading_ms: number | null; silence_trailing_ms: number | null; silence_total_ms: string | null; waveform_peaks: number[] | null; checksum_matches: boolean; created_at: Date;
}

export interface AnalysisView {
  id: string; mediaAssetVersionId: string; outputId: string | null; purpose: 'source' | 'processed'; analyzer: string; analyzerVersion: string;
  container: string | null; codec: string | null; durationMs: number; sampleRate: number; channels: number; bitDepth: number | null;
  integratedLufs: number | null; loudnessRangeLu: number | null; truePeakDbtp: number | null; samplePeakDbfs: number | null; clippedSamples: number;
  silenceLeadingMs: number; silenceTrailingMs: number; silenceTotalMs: number; waveformPeaks: number[]; checksumMatches: boolean; createdAt: Date;
}

const n = (v: string | number | null): number | null => (v === null ? null : Number(v));

export function toAnalysisView(r: AnalysisRow): AnalysisView {
  return {
    id: r.id, mediaAssetVersionId: r.media_asset_version_id, outputId: r.output_id, purpose: r.purpose, analyzer: r.analyzer, analyzerVersion: r.analyzer_version,
    container: r.container, codec: r.codec, durationMs: Number(r.duration_ms ?? 0), sampleRate: r.sample_rate ?? 0, channels: r.channels ?? 0, bitDepth: r.bit_depth,
    integratedLufs: n(r.integrated_lufs), loudnessRangeLu: n(r.loudness_range_lu), truePeakDbtp: n(r.true_peak_dbtp), samplePeakDbfs: n(r.sample_peak_dbfs),
    clippedSamples: Number(r.clipped_samples ?? 0), silenceLeadingMs: r.silence_leading_ms ?? 0, silenceTrailingMs: r.silence_trailing_ms ?? 0, silenceTotalMs: Number(r.silence_total_ms ?? 0),
    waveformPeaks: r.waveform_peaks ?? [], checksumMatches: r.checksum_matches, createdAt: r.created_at,
  };
}
