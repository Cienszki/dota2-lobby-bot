export type InhouseMode = 'tournament' | 'inhouse';

export interface InhouseSettings {
  mode?: InhouseMode;
  published?: boolean;
  locked?: boolean;
  reservationTtlSeconds?: number;
  idleLobbyExpiryMinutes?: number;
  publishGateGames?: number;
  leagueId?: number;
  gameMode?: number;
  serverRegion?: number;
  dotaTvDelay?: number;
}

export const DEFAULT_INHOUSE_SETTINGS: Required<InhouseSettings> = {
  mode: 'inhouse',
  published: false,
  locked: false,
  reservationTtlSeconds: 300,
  idleLobbyExpiryMinutes: 45,
  publishGateGames: 3,
  leagueId: 0,
  gameMode: 2,
  serverRegion: 8,
  dotaTvDelay: 120,
};

export function normalizeInhouseSettings(input?: Record<string, unknown>): InhouseSettings {
  const raw = (input ?? {}) as Record<string, unknown>;

  const mode = typeof raw.mode === 'string' ? raw.mode as InhouseMode : DEFAULT_INHOUSE_SETTINGS.mode;

  return {
    mode,
    published: typeof raw.published === 'boolean' ? raw.published : DEFAULT_INHOUSE_SETTINGS.published,
    locked: typeof raw.locked === 'boolean' ? raw.locked : DEFAULT_INHOUSE_SETTINGS.locked,
    reservationTtlSeconds: typeof raw.reservationTtlSeconds === 'number'
      ? raw.reservationTtlSeconds
      : DEFAULT_INHOUSE_SETTINGS.reservationTtlSeconds,
    idleLobbyExpiryMinutes: typeof raw.idleLobbyExpiryMinutes === 'number'
      ? raw.idleLobbyExpiryMinutes
      : DEFAULT_INHOUSE_SETTINGS.idleLobbyExpiryMinutes,
    publishGateGames: typeof raw.publishGateGames === 'number'
      ? raw.publishGateGames
      : DEFAULT_INHOUSE_SETTINGS.publishGateGames,
    leagueId: typeof raw.leagueId === 'number' ? raw.leagueId : DEFAULT_INHOUSE_SETTINGS.leagueId,
    gameMode: typeof raw.gameMode === 'number' ? raw.gameMode : DEFAULT_INHOUSE_SETTINGS.gameMode,
    serverRegion: typeof raw.serverRegion === 'number'
      ? raw.serverRegion
      : DEFAULT_INHOUSE_SETTINGS.serverRegion,
    dotaTvDelay: typeof raw.dotaTvDelay === 'number'
      ? raw.dotaTvDelay
      : DEFAULT_INHOUSE_SETTINGS.dotaTvDelay,
  };
}
