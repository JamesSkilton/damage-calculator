// The legacy migration runner creates this schema before TypeORM migrations run.
export class LegacySchemaBaseline1700000000000 {
  async up() {}

  async down() {
    throw new Error('The legacy schema baseline cannot be reverted.');
  }
}
