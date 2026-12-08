// @ts-check
/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.alterTable('sections', table => {
    table.index(['entity_ref'], 'sections_entity_idx');
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('sections', table => {
    table.dropIndex(['entity_ref'], 'sections_entity_idx');
  });
};
