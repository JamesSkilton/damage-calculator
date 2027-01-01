import type { EntityManager } from 'typeorm';
import { RunEntity } from '../entities';

export function runRepository(manager: EntityManager) {
  const runs = manager.getRepository(RunEntity);
  return {
    list: (libraryId: string) =>
      runs.find({
        where: { library_id: libraryId },
        order: { updated_at: 'DESC' },
      }),
    find: (libraryId: string, id: string) =>
      runs.findOneBy({ id, library_id: libraryId }),
    lock: (libraryId: string, id: string) =>
      runs
        .createQueryBuilder('run')
        .setLock('pessimistic_write')
        .where('run.id = :id AND run.library_id = :libraryId', {
          id,
          libraryId,
        })
        .getOne(),
    count: (libraryId: string) => runs.countBy({ library_id: libraryId }),
    create: (run: {
      id: string;
      library_id: string;
      game_id: string | null;
      game_name: string;
      title: string;
      generation: number;
      data_json: string;
    }) =>
      runs.insert({
        ...run,
        revision: 1,
        created_at: () => 'SYSUTCDATETIME()',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    update: (id: string, title: string, data: string) =>
      runs.update(id, {
        title,
        data_json: data,
        revision: () => 'revision + 1',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    remove: (libraryId: string, id: string) =>
      runs.delete({ id, library_id: libraryId }),
  };
}
