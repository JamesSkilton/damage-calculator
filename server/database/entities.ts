import { EntitySchema } from 'typeorm';

export interface PresetLibrary {
  id: string;
  name: string;
  read_code_hash: string;
  owner_code_hash: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  base_stats_json: string | null;
  move_powers_json: string | null;
  presets?: UserPreset[];
  idempotencyKeys?: IdempotencyKey[];
  games?: GameRow[];
  runs?: RunRow[];
}

export interface UserPreset {
  id: string;
  library_id: string;
  generation: number;
  species: string;
  build_name: string;
  payload_json: string;
  source_format: string;
  trainer_name: string | null;
  source_preset_id: string | null;
  source_library_id: string | null;
  created_at: Date;
  updated_at: Date;
  library?: PresetLibrary;
}

export interface IdempotencyKey {
  library_id: string;
  key: string;
  response_json: string;
  created_at: Date;
  library?: PresetLibrary;
}

export interface GameRow {
  id: string;
  library_id: string;
  name: string;
  generation: number;
  routes_json: string;
  created_at: Date;
  updated_at: Date;
  library?: PresetLibrary;
  runs?: RunRow[];
}

export interface RunRow {
  id: string;
  library_id: string;
  game_id: string | null;
  game_name: string;
  title: string;
  generation: number;
  data_json: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  library?: PresetLibrary;
  game?: GameRow | null;
}

const libraryRelation = (foreignKeyConstraintName: string) => ({
  type: 'many-to-one' as const,
  target: 'PresetLibrary',
  joinColumn: {
    name: 'library_id',
    referencedColumnName: 'id',
    foreignKeyConstraintName,
  },
  onDelete: 'CASCADE' as const,
});

export const LibraryEntity = new EntitySchema<PresetLibrary>({
  name: 'PresetLibrary',
  tableName: 'preset_libraries',
  columns: {
    id: { type: 'uniqueidentifier', primary: true },
    name: { type: 'nvarchar', length: 80 },
    read_code_hash: { type: 'char', length: 64 },
    owner_code_hash: { type: 'char', length: 64 },
    revision: { type: 'int', default: 1 },
    created_at: { type: 'datetime2', precision: 3 },
    updated_at: { type: 'datetime2', precision: 3 },
    base_stats_json: { type: 'nvarchar', length: 'MAX', nullable: true },
    move_powers_json: { type: 'nvarchar', length: 'MAX', nullable: true },
  },
  uniques: [
    { name: 'UQ_preset_libraries_read', columns: ['read_code_hash'] },
    { name: 'UQ_preset_libraries_owner', columns: ['owner_code_hash'] },
  ],
  relations: {
    presets: {
      type: 'one-to-many',
      target: 'UserPreset',
      inverseSide: 'library',
    },
    idempotencyKeys: {
      type: 'one-to-many',
      target: 'IdempotencyKey',
      inverseSide: 'library',
    },
    games: {
      type: 'one-to-many',
      target: 'NuzlockeGame',
      inverseSide: 'library',
    },
    runs: {
      type: 'one-to-many',
      target: 'NuzlockeRun',
      inverseSide: 'library',
    },
  },
});

export const PresetEntity = new EntitySchema<UserPreset>({
  name: 'UserPreset',
  tableName: 'user_presets',
  columns: {
    id: { type: 'uniqueidentifier', primary: true },
    library_id: { type: 'uniqueidentifier' },
    generation: { type: 'tinyint' },
    species: {
      type: 'nvarchar',
      length: 100,
      collation: 'Latin1_General_100_CI_AS',
    },
    build_name: {
      type: 'nvarchar',
      length: 200,
      collation: 'Latin1_General_100_CI_AS',
    },
    payload_json: { type: 'nvarchar', length: 'MAX' },
    source_format: { type: 'varchar', length: 10 },
    trainer_name: { type: 'nvarchar', length: 200, nullable: true },
    source_preset_id: { type: 'nvarchar', length: 300, nullable: true },
    source_library_id: { type: 'nvarchar', length: 100, nullable: true },
    created_at: { type: 'datetime2', precision: 3 },
    updated_at: { type: 'datetime2', precision: 3 },
  },
  relations: { library: libraryRelation('FK_user_presets_library') },
  uniques: [
    {
      name: 'UQ_user_presets_identity',
      columns: ['library_id', 'generation', 'species', 'build_name'],
    },
  ],
  indices: [
    {
      name: 'IX_user_presets_library_species',
      columns: ['library_id', 'species'],
    },
    {
      name: 'IX_user_presets_trainer_name',
      columns: ['library_id', 'trainer_name'],
    },
  ],
});

export const IdempotencyEntity = new EntitySchema<IdempotencyKey>({
  name: 'IdempotencyKey',
  tableName: 'idempotency_keys',
  columns: {
    library_id: {
      type: 'uniqueidentifier',
      primary: true,
      primaryKeyConstraintName: 'PK_idempotency_keys',
    },
    key: {
      type: 'nvarchar',
      length: 128,
      primary: true,
      primaryKeyConstraintName: 'PK_idempotency_keys',
    },
    response_json: { type: 'nvarchar', length: 'MAX' },
    created_at: { type: 'datetime2', precision: 3 },
  },
  relations: { library: libraryRelation('FK_idempotency_library') },
});

export const GameEntity = new EntitySchema<GameRow>({
  name: 'NuzlockeGame',
  tableName: 'nuzlocke_games',
  columns: {
    id: { type: 'uniqueidentifier', primary: true },
    library_id: { type: 'uniqueidentifier' },
    name: {
      type: 'nvarchar',
      length: 80,
      collation: 'Latin1_General_100_CI_AS',
    },
    generation: { type: 'tinyint' },
    routes_json: { type: 'nvarchar', length: 'MAX' },
    created_at: { type: 'datetime2', precision: 3 },
    updated_at: { type: 'datetime2', precision: 3 },
  },
  relations: {
    library: libraryRelation('FK_nuzlocke_games_library'),
    runs: { type: 'one-to-many', target: 'NuzlockeRun', inverseSide: 'game' },
  },
  uniques: [
    { name: 'UQ_nuzlocke_games_name', columns: ['library_id', 'name'] },
  ],
});

export const RunEntity = new EntitySchema<RunRow>({
  name: 'NuzlockeRun',
  tableName: 'nuzlocke_runs',
  columns: {
    id: { type: 'uniqueidentifier', primary: true },
    library_id: { type: 'uniqueidentifier' },
    game_id: { type: 'uniqueidentifier', nullable: true },
    game_name: { type: 'nvarchar', length: 80 },
    title: { type: 'nvarchar', length: 80 },
    generation: { type: 'tinyint' },
    data_json: { type: 'nvarchar', length: 'MAX' },
    revision: { type: 'int', default: 1 },
    created_at: { type: 'datetime2', precision: 3 },
    updated_at: { type: 'datetime2', precision: 3 },
  },
  relations: {
    library: libraryRelation('FK_nuzlocke_runs_library'),
    game: {
      type: 'many-to-one',
      target: 'NuzlockeGame',
      joinColumn: { name: 'game_id', referencedColumnName: 'id' },
      nullable: true,
      createForeignKeyConstraints: false,
    },
  },
  indices: [{ name: 'IX_nuzlocke_runs_library', columns: ['library_id'] }],
});

export const entities = [
  LibraryEntity,
  PresetEntity,
  IdempotencyEntity,
  GameEntity,
  RunEntity,
];
