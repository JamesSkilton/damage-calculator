import type { EntityManager } from 'typeorm';
import { PresetEntity } from '../entities';
import type { StoredPreset } from '../../shared/validation';

const fields = (preset: StoredPreset) => ({
  generation: preset.generation,
  species: preset.species,
  build_name: preset.buildName,
  payload_json: JSON.stringify(preset),
  source_format: preset.sourceFormat,
  trainer_name: preset.trainerName ?? null,
  source_preset_id: preset.sourcePresetId ?? null,
  source_library_id: preset.sourceLibraryId ?? null,
});

export function presetRepository(manager: EntityManager) {
  const presets = manager.getRepository(PresetEntity);
  return {
    list: (libraryId: string) =>
      presets.find({
        where: { library_id: libraryId },
        order: { species: 'ASC', build_name: 'ASC' },
      }),
    find: (libraryId: string, id: string) =>
      presets.findOneBy({ id, library_id: libraryId }),
    count: (libraryId: string) => presets.countBy({ library_id: libraryId }),
    findIdentity: (libraryId: string, preset: StoredPreset) =>
      presets.findOneBy({
        library_id: libraryId,
        generation: preset.generation,
        species: preset.species,
        build_name: preset.buildName,
      }),
    create: (libraryId: string, id: string, preset: StoredPreset) =>
      presets.insert({
        id,
        library_id: libraryId,
        ...fields(preset),
        created_at: () => 'SYSUTCDATETIME()',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    update: (id: string, preset: StoredPreset) =>
      presets.update(id, {
        ...fields(preset),
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    updatePayload: (id: string, payload: string) =>
      presets.update(id, {
        payload_json: payload,
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    remove: (libraryId: string, id: string) =>
      presets.delete({ id, library_id: libraryId }),
  };
}
