import type { DataSource } from 'typeorm';
import { GameEntity, RunEntity } from '../entities';

export function gameRepository(source: DataSource) {
  const games = source.getRepository(GameEntity);
  return {
    find: (libraryId: string, id: string) =>
      games.findOneBy({ id, library_id: libraryId }),
    list: (libraryId: string) =>
      games.find({ where: { library_id: libraryId }, order: { name: 'ASC' } }),
    count: (libraryId: string) => games.countBy({ library_id: libraryId }),
    create: (
      libraryId: string,
      id: string,
      name: string,
      generation: number,
      routes: string,
    ) =>
      games.insert({
        id,
        library_id: libraryId,
        name,
        generation,
        routes_json: routes,
        created_at: () => 'SYSUTCDATETIME()',
        updated_at: () => 'SYSUTCDATETIME()',
      }),
    update: (
      libraryId: string,
      id: string,
      name: string,
      generation: number,
      routes: string,
    ) =>
      games.update(
        { id, library_id: libraryId },
        {
          name,
          generation,
          routes_json: routes,
          updated_at: () => 'SYSUTCDATETIME()',
        },
      ),
    remove: (libraryId: string, id: string) =>
      source.transaction(async (manager) => {
        const result = await manager.delete(GameEntity, {
          id,
          library_id: libraryId,
        });
        if (!result.affected) return false;
        await manager.update(
          RunEntity,
          { game_id: id, library_id: libraryId },
          { game_id: null },
        );
        return true;
      }),
  };
}
