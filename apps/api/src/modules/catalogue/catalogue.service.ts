import { Injectable } from '@nestjs/common';
import { mapDbError } from '../../common/db-errors';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';

type Ctx = AuthContext;
type Row = Record<string, unknown>;

/**
 * Catalogue CRUD. Every query runs under the caller's tenant RLS context, and
 * every cross-entity link uses composite tenant FKs, so a reference to another
 * tenant's row is indistinguishable from a missing one (404). Nothing is
 * deleted: items are archived.
 */
@Injectable()
export class CatalogueService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private run<T>(auth: Ctx, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, fn).catch(mapDbError);
  }

  /** Runs a write inside a savepoint so a constraint violation maps cleanly, then audits it. */
  private async write<T>(auth: Ctx, tx: Tx, action: string, type: string, client: ClientMeta, fn: () => Promise<T & { id?: string }>, meta: Record<string, unknown> = {}): Promise<T> {
    const r = await tx.savepoint(fn);
    await this.audit.record(tx, { action, tenantId: auth.tenantId, actorUserId: auth.userId, targetType: type, targetId: r.id, metadata: meta, client });
    return r;
  }

  private async getOr404<T extends Row>(tx: Tx, sql: string, id: string, what: string): Promise<T> {
    const row = await tx.maybeOne<T>(sql, [id]);
    if (!row) throw Errors.notFound(what);
    return row;
  }

  // ---------------------------------------------------------------- artists ---
  private static readonly ARTIST = `SELECT id, name, artist_type AS "artistType", status, bio, created_at AS "createdAt", updated_at AS "updatedAt" FROM artists`;

  listArtists(auth: Ctx, status?: string) {
    return this.run(auth, (tx) => tx.many(`${CatalogueService.ARTIST} WHERE ($1::text IS NULL OR status = $1) ORDER BY lower(name) LIMIT 500`, [status ?? null]));
  }

  getArtist(auth: Ctx, id: string) {
    return this.run(auth, async (tx) => {
      const artist = await this.getOr404(tx, `${CatalogueService.ARTIST} WHERE id = $1`, id, 'Artist');
      const personas = await tx.many(
        `SELECT p.id, p.version, p.display_name AS "displayName", p.persona_summary AS "personaSummary", p.identity_guidelines AS "identityGuidelines", p.status, p.created_at AS "createdAt",
                COALESCE((SELECT json_agg(json_build_object('id', r.id, 'referenceKind', r.reference_kind, 'mediaAssetVersionId', r.media_asset_version_id, 'authorizationStatus', r.authorization_status,
                          'consentRecordId', r.consent_record_id, 'description', r.description) ORDER BY r.created_at) FROM artist_persona_references r WHERE r.persona_id = p.id), '[]') AS "references"
           FROM artist_personas p WHERE p.artist_id = $1 ORDER BY p.version DESC`, [id]);
      return { ...artist, personas };
    });
  }

  createArtist(auth: Ctx, dto: { name: string; artistType: string; bio?: string }, client: ClientMeta) {
    return this.run(auth, (tx) => this.write(auth, tx, 'artist.created', 'artist', client, () => tx.one<{ id: string }>(
      'INSERT INTO artists (tenant_id, name, artist_type, bio, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id', [auth.tenantId, dto.name, dto.artistType, dto.bio ?? '', auth.userId]))
      .then((r) => this.getOr404(tx, `${CatalogueService.ARTIST} WHERE id = $1`, r.id, 'Artist')));
  }

  updateArtist(auth: Ctx, id: string, dto: { name?: string; artistType?: string; bio?: string; status?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM artists WHERE id = $1 FOR UPDATE', id, 'Artist');
      await this.write(auth, tx, dto.status === 'archived' ? 'artist.archived' : 'artist.updated', 'artist', client, async () => {
        await tx.exec('UPDATE artists SET name = COALESCE($2, name), artist_type = COALESCE($3, artist_type), bio = COALESCE($4, bio), status = COALESCE($5, status) WHERE id = $1',
          [id, dto.name ?? null, dto.artistType ?? null, dto.bio ?? null, dto.status ?? null]);
        return { id };
      });
      return this.getOr404(tx, `${CatalogueService.ARTIST} WHERE id = $1`, id, 'Artist');
    });
  }

  createPersona(auth: Ctx, artistId: string, dto: { displayName: string; personaSummary: string; identityGuidelines?: Record<string, unknown> }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      const a = await this.getOr404<{ id: string; artist_type: string }>(tx, 'SELECT id, artist_type FROM artists WHERE id = $1', artistId, 'Artist');
      if (a.artist_type === 'human') throw Errors.conflict('Personas are for virtual and hybrid artists');
      return this.write(auth, tx, 'artist_persona.created', 'artist', client, () => tx.one<{ id: string; version: number }>(
        'INSERT INTO artist_personas (tenant_id, artist_id, display_name, persona_summary, identity_guidelines, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, version',
        [auth.tenantId, artistId, dto.displayName, dto.personaSummary, JSON.stringify(dto.identityGuidelines ?? {}), auth.userId]));
    });
  }

  setPersonaStatus(auth: Ctx, artistId: string, personaId: string, status: string, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      const n = await tx.exec('UPDATE artist_personas SET status = $3 WHERE id = $2 AND artist_id = $1', [artistId, personaId, status]);
      if (n === 0) throw Errors.notFound('Persona');
      await this.audit.record(tx, { action: 'artist_persona.status_changed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'artist_persona', targetId: personaId, metadata: { status }, client });
      return { id: personaId, status };
    });
  }

  /** Adds a visual/vocal/likeness reference. It starts UNVERIFIED: authorisation comes from a linked consent, never from this call. */
  addPersonaReference(auth: Ctx, artistId: string, personaId: string, dto: { referenceKind: string; mediaAssetVersionId: string; description?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      if (!(await tx.maybeOne('SELECT 1 FROM artist_personas WHERE id = $2 AND artist_id = $1', [artistId, personaId]))) throw Errors.notFound('Persona');
      const v = await tx.maybeOne<{ status: string }>('SELECT status FROM media_asset_versions WHERE id = $1', [dto.mediaAssetVersionId]);
      if (!v) throw Errors.notFound('Media file');
      if (v.status !== 'verified') throw Errors.conflict('Only a verified file can be used as a reference');
      return this.write(auth, tx, 'artist_persona_reference.added', 'artist_persona', client, () => tx.one<{ id: string; authorization_status: string }>(
        'INSERT INTO artist_persona_references (tenant_id, persona_id, reference_kind, media_asset_version_id, description, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, authorization_status',
        [auth.tenantId, personaId, dto.referenceKind, dto.mediaAssetVersionId, dto.description ?? '', auth.userId]));
    });
  }

  // ------------------------------------------------------------------ works ---
  private static readonly WORK = `SELECT id, title, iswc, language, status, created_at AS "createdAt", updated_at AS "updatedAt" FROM musical_works`;
  listWorks(auth: Ctx, status?: string) { return this.run(auth, (tx) => tx.many(`${CatalogueService.WORK} WHERE ($1::text IS NULL OR status = $1) ORDER BY lower(title) LIMIT 500`, [status ?? null])); }
  getWork(auth: Ctx, id: string) {
    return this.run(auth, async (tx) => ({
      ...(await this.getOr404(tx, `${CatalogueService.WORK} WHERE id = $1`, id, 'Musical work')),
      versions: await tx.many('SELECT id, version, lyrics, musical_key AS "musicalKey", tempo_bpm AS "tempoBpm", notes, created_at AS "createdAt" FROM composition_versions WHERE work_id = $1 ORDER BY version DESC', [id]),
    }));
  }
  createWork(auth: Ctx, dto: { title: string; iswc?: string; language?: string }, client: ClientMeta) {
    return this.run(auth, (tx) => this.write(auth, tx, 'work.created', 'musical_work', client, () => tx.one<{ id: string }>(
      'INSERT INTO musical_works (tenant_id, title, iswc, language, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id', [auth.tenantId, dto.title, dto.iswc ?? null, dto.language ?? null, auth.userId]))
      .then((r) => this.getOr404(tx, `${CatalogueService.WORK} WHERE id = $1`, r.id, 'Musical work')));
  }
  updateWork(auth: Ctx, id: string, dto: { title?: string; iswc?: string; language?: string; status?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM musical_works WHERE id = $1 FOR UPDATE', id, 'Musical work');
      await this.write(auth, tx, dto.status === 'archived' ? 'work.archived' : 'work.updated', 'musical_work', client, async () => {
        await tx.exec('UPDATE musical_works SET title = COALESCE($2, title), iswc = COALESCE($3, iswc), language = COALESCE($4, language), status = COALESCE($5, status) WHERE id = $1', [id, dto.title ?? null, dto.iswc ?? null, dto.language ?? null, dto.status ?? null]);
        return { id };
      });
      return this.getOr404(tx, `${CatalogueService.WORK} WHERE id = $1`, id, 'Musical work');
    });
  }
  addCompositionVersion(auth: Ctx, workId: string, dto: { lyrics?: string; musicalKey?: string; tempoBpm?: number; notes?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM musical_works WHERE id = $1', workId, 'Musical work');
      return this.write(auth, tx, 'composition_version.created', 'musical_work', client, () => tx.one<{ id: string; version: number }>(
        'INSERT INTO composition_versions (tenant_id, work_id, lyrics, musical_key, tempo_bpm, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, version',
        [auth.tenantId, workId, dto.lyrics ?? null, dto.musicalKey ?? null, dto.tempoBpm ?? null, dto.notes ?? '', auth.userId]), { workId });
    });
  }

  // ------------------------------------------------------------- recordings ---
  private static readonly REC = `SELECT r.id, r.title, r.isrc, r.status, r.work_id AS "workId", r.artist_id AS "artistId", w.title AS "workTitle", a.name AS "artistName", r.created_at AS "createdAt", r.updated_at AS "updatedAt"
    FROM recordings r LEFT JOIN musical_works w ON w.id = r.work_id LEFT JOIN artists a ON a.id = r.artist_id`;
  listRecordings(auth: Ctx, status?: string) { return this.run(auth, (tx) => tx.many(`${CatalogueService.REC} WHERE ($1::text IS NULL OR r.status = $1) ORDER BY lower(r.title) LIMIT 500`, [status ?? null])); }
  getRecording(auth: Ctx, id: string) {
    return this.run(auth, async (tx) => ({
      ...(await this.getOr404(tx, `${CatalogueService.REC} WHERE r.id = $1`, id, 'Recording')),
      versions: await tx.many(
        `SELECT v.id, v.version, v.version_kind AS "versionKind", v.duration_ms AS "durationMs", v.notes, v.media_asset_version_id AS "mediaAssetVersionId", v.created_at AS "createdAt"
           FROM recording_versions v WHERE v.recording_id = $1 ORDER BY v.version DESC`, [id]),
      assets: await tx.many('SELECT id, name, asset_kind AS "assetKind", status FROM media_assets WHERE recording_id = $1 ORDER BY created_at', [id]),
    }));
  }
  createRecording(auth: Ctx, dto: { title: string; workId?: string; artistId?: string; isrc?: string }, client: ClientMeta) {
    return this.run(auth, (tx) => this.write(auth, tx, 'recording.created', 'recording', client, () => tx.one<{ id: string }>(
      'INSERT INTO recordings (tenant_id, title, work_id, artist_id, isrc, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [auth.tenantId, dto.title, dto.workId ?? null, dto.artistId ?? null, dto.isrc ?? null, auth.userId]))
      .then((r) => this.getOr404(tx, `${CatalogueService.REC} WHERE r.id = $1`, r.id, 'Recording')));
  }
  updateRecording(auth: Ctx, id: string, dto: { title?: string; workId?: string; artistId?: string; isrc?: string; status?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM recordings WHERE id = $1 FOR UPDATE', id, 'Recording');
      await this.write(auth, tx, dto.status === 'archived' ? 'recording.archived' : 'recording.updated', 'recording', client, async () => {
        await tx.exec('UPDATE recordings SET title = COALESCE($2, title), work_id = COALESCE($3, work_id), artist_id = COALESCE($4, artist_id), isrc = COALESCE($5, isrc), status = COALESCE($6, status) WHERE id = $1',
          [id, dto.title ?? null, dto.workId ?? null, dto.artistId ?? null, dto.isrc ?? null, dto.status ?? null]);
        return { id };
      });
      return this.getOr404(tx, `${CatalogueService.REC} WHERE r.id = $1`, id, 'Recording');
    });
  }
  /** Only a VERIFIED file may back a recording version (enforced here and by a DB trigger). */
  addRecordingVersion(auth: Ctx, recordingId: string, dto: { versionKind: string; mediaAssetVersionId: string; durationMs?: number; notes?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM recordings WHERE id = $1', recordingId, 'Recording');
      return this.write(auth, tx, 'recording_version.created', 'recording', client, () => tx.one<{ id: string; version: number }>(
        'INSERT INTO recording_versions (tenant_id, recording_id, version_kind, media_asset_version_id, duration_ms, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, version',
        [auth.tenantId, recordingId, dto.versionKind, dto.mediaAssetVersionId, dto.durationMs ?? null, dto.notes ?? '', auth.userId]), { recordingId });
    });
  }

  // ----------------------------------------------------------------- videos ---
  private static readonly VID = `SELECT v.id, v.title, v.video_kind AS "videoKind", v.status, v.recording_id AS "recordingId", v.artist_id AS "artistId", v.created_at AS "createdAt", v.updated_at AS "updatedAt" FROM audiovisual_works v`;
  listVideos(auth: Ctx, status?: string) { return this.run(auth, (tx) => tx.many(`${CatalogueService.VID} WHERE ($1::text IS NULL OR v.status = $1) ORDER BY lower(v.title) LIMIT 500`, [status ?? null])); }
  getVideo(auth: Ctx, id: string) { return this.run(auth, (tx) => this.getOr404(tx, `${CatalogueService.VID} WHERE v.id = $1`, id, 'Audiovisual work')); }
  createVideo(auth: Ctx, dto: { title: string; videoKind: string; recordingId?: string; artistId?: string }, client: ClientMeta) {
    return this.run(auth, (tx) => this.write(auth, tx, 'video.created', 'audiovisual_work', client, () => tx.one<{ id: string }>(
      'INSERT INTO audiovisual_works (tenant_id, title, video_kind, recording_id, artist_id, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [auth.tenantId, dto.title, dto.videoKind, dto.recordingId ?? null, dto.artistId ?? null, auth.userId]))
      .then((r) => this.getOr404(tx, `${CatalogueService.VID} WHERE v.id = $1`, r.id, 'Audiovisual work')));
  }
  updateVideo(auth: Ctx, id: string, dto: { title?: string; videoKind?: string; recordingId?: string; artistId?: string; status?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM audiovisual_works WHERE id = $1 FOR UPDATE', id, 'Audiovisual work');
      await this.write(auth, tx, dto.status === 'archived' ? 'video.archived' : 'video.updated', 'audiovisual_work', client, async () => {
        await tx.exec('UPDATE audiovisual_works SET title = COALESCE($2, title), video_kind = COALESCE($3, video_kind), recording_id = COALESCE($4, recording_id), artist_id = COALESCE($5, artist_id), status = COALESCE($6, status) WHERE id = $1',
          [id, dto.title ?? null, dto.videoKind ?? null, dto.recordingId ?? null, dto.artistId ?? null, dto.status ?? null]);
        return { id };
      });
      return this.getOr404(tx, `${CatalogueService.VID} WHERE v.id = $1`, id, 'Audiovisual work');
    });
  }

  // --------------------------------------------------------------- releases ---
  private static readonly REL = `SELECT r.id, r.title, r.release_type AS "releaseType", r.status, r.artist_id AS "artistId", to_char(r.planned_release_date, 'YYYY-MM-DD') AS "plannedReleaseDate",
      r.authorized_by AS "authorizedBy", r.authorized_at AS "authorizedAt", r.authorization_id AS "authorizationId", r.distribution_status AS "distributionStatus",
      EXISTS (SELECT 1 FROM release_remediations x WHERE x.release_id = r.id AND x.status = 'open') AS "remediationOpen",
      (SELECT a.invalidation_reason FROM release_authorizations a WHERE a.release_id = r.id AND a.status = 'invalidated' ORDER BY a.invalidated_at DESC LIMIT 1) AS "lastInvalidationReason",
      r.created_at AS "createdAt", r.updated_at AS "updatedAt" FROM releases r`;
  listReleases(auth: Ctx, status?: string) { return this.run(auth, (tx) => tx.many(`${CatalogueService.REL} WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 500`, [status ?? null])); }
  getRelease(auth: Ctx, id: string) {
    return this.run(auth, async (tx) => ({
      ...(await this.getOr404(tx, `${CatalogueService.REL} WHERE r.id = $1`, id, 'Release')),
      tracks: await tx.many(
        `SELECT t.id, t.position, t.recording_id AS "recordingId", rec.title,
                (SELECT c.outcome FROM rights_subjects s JOIN rights_clearances c ON c.subject_id = s.id AND c.status = 'current' WHERE s.recording_id = rec.id) AS "clearanceOutcome"
           FROM release_tracks t JOIN recordings rec ON rec.id = t.recording_id WHERE t.release_id = $1 ORDER BY t.position`, [id]),
    }));
  }
  createRelease(auth: Ctx, dto: { title: string; releaseType: string; artistId?: string; plannedReleaseDate?: string }, client: ClientMeta) {
    return this.run(auth, (tx) => this.write(auth, tx, 'release.created', 'release', client, () => tx.one<{ id: string }>(
      'INSERT INTO releases (tenant_id, title, release_type, artist_id, planned_release_date, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [auth.tenantId, dto.title, dto.releaseType, dto.artistId ?? null, dto.plannedReleaseDate ?? null, auth.userId])).then((r) => this.getOr404(tx, `${CatalogueService.REL} WHERE r.id = $1`, r.id, 'Release')));
  }
  updateRelease(auth: Ctx, id: string, dto: { title?: string; releaseType?: string; artistId?: string; plannedReleaseDate?: string; status?: string }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      const cur = await this.getOr404<{ status: string }>(tx, 'SELECT status FROM releases WHERE id = $1 FOR UPDATE', id, 'Release');
      if (cur.status === 'authorized' || cur.status === 'remediation') throw Errors.conflict(`A release that is ${cur.status} cannot be edited`);
      await this.write(auth, tx, 'release.updated', 'release', client, async () => {
        await tx.exec('UPDATE releases SET title = COALESCE($2, title), release_type = COALESCE($3, release_type), artist_id = COALESCE($4, artist_id), planned_release_date = COALESCE($5, planned_release_date), status = COALESCE($6, status) WHERE id = $1',
          [id, dto.title ?? null, dto.releaseType ?? null, dto.artistId ?? null, dto.plannedReleaseDate ?? null, dto.status ?? null]);
        return { id };
      });
      return this.getOr404(tx, `${CatalogueService.REL} WHERE r.id = $1`, id, 'Release');
    });
  }
  addTrack(auth: Ctx, releaseId: string, dto: { recordingId: string; position: number }, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      await this.getOr404(tx, 'SELECT id FROM releases WHERE id = $1', releaseId, 'Release');
      return this.write(auth, tx, 'release_track.added', 'release', client, () => tx.one<{ id: string }>(
        'INSERT INTO release_tracks (tenant_id, release_id, position, recording_id) VALUES ($1, $2, $3, $4) RETURNING id', [auth.tenantId, releaseId, dto.position, dto.recordingId]), { releaseId });
    });
  }
  removeTrack(auth: Ctx, releaseId: string, trackId: string, client: ClientMeta) {
    return this.run(auth, async (tx) => {
      const n = await tx.exec('DELETE FROM release_tracks WHERE id = $2 AND release_id = $1', [releaseId, trackId]);
      if (n === 0) throw Errors.notFound('Track');
      await this.audit.record(tx, { action: 'release_track.removed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'release', targetId: releaseId, metadata: { trackId }, client });
    });
  }
}
