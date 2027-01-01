import type { EntityManager } from 'typeorm';
import {
  IdempotencyEntity,
  LibraryEntity,
  PresetEntity,
  type PresetLibrary,
} from '../entities';

export function libraryRepository(manager: EntityManager) {
  const libraries = manager.getRepository(LibraryEntity);
  const presets = manager.getRepository(PresetEntity);
  const keys = manager.getRepository(IdempotencyEntity);
  const withCount = async (library: PresetLibrary) => ({
    ...library,
    preset_count: await presets.countBy({ library_id: library.id }),
  });
  const findByCodeHash = (hash: string) =>
    libraries.findOne({
      where: [{ read_code_hash: hash }, { owner_code_hash: hash }],
    });

  return {
    async find(id: string) {
      const library = await libraries.findOneBy({ id });
      return library ? withCount(library) : null;
    },
    async findWithCountByCodeHash(hash: string) {
      const library = await findByCodeHash(hash);
      return library
        ? {
            row: await withCount(library),
            isOwner:
              library.owner_code_hash.toLowerCase() === hash.toLowerCase(),
          }
        : undefined;
    },
    findByCodeHash,
    lock: (id: string) =>
      libraries
        .createQueryBuilder('library')
        .setLock('pessimistic_write')
        .where('library.id = :id', { id })
        .getOne(),
    create: (id: string, name: string, readHash: string, ownerHash: string) =>
      libraries.insert({
        id,
        name,
        read_code_hash: readHash,
        owner_code_hash: ownerHash,
        revision: 1,
        created_at: () => 'SYSUTCDATETIME()',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    bump: (id: string) =>
      libraries.update(id, {
        revision: () => 'revision + 1',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    setBaseStats: (id: string, json: string) =>
      libraries.update(id, { base_stats_json: json }),
    setMovePowers: (id: string, json: string) =>
      libraries.update(id, { move_powers_json: json }),
    rotateCodes: (id: string, readHash: string, ownerHash: string) =>
      libraries.update(id, {
        read_code_hash: readHash,
        owner_code_hash: ownerHash,
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    findIdempotencyKey: (libraryId: string, key: string) =>
      keys.findOneBy({ library_id: libraryId, key }),
    saveIdempotencyKey: (libraryId: string, key: string, json: string) =>
      keys.insert({
        library_id: libraryId,
        key,
        response_json: json,
        created_at: () => 'SYSUTCDATETIME()',
      }),
  };
}
