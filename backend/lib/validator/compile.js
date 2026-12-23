import fs from "node:fs";
import { createAccessAjv, createAccessSchema, createBodyAjv, createParamsAjv } from "./ajv.js";

/**
 * Compiles schemas when they're first used. In the production binary this whole file is replaced by the validators
 * that tools/precompile-schemas.js generates, as Ajv compiles a schema by generating code from a string and the
 * binary can't run such code.
 */

const bodyAjv = createBodyAjv();
const paramsAjv = createParamsAjv();
const accessAjv = createAccessAjv();
const accessValidators = new Map();

/**
 * @param   {Object} schema  From the OpenAPI schema
 * @returns {Function}
 */
const compileBody = (schema) => bodyAjv.compile(schema);

/**
 * @param   {Object} schema  From param-schemas.js
 * @returns {Function}
 */
const compileParams = (schema) => paramsAjv.compile(schema);

/**
 * @param   {string} permission  ie: 'proxy_hosts:create'
 * @returns {Function}
 */
const compileAccess = (permission) => {
	let validate = accessValidators.get(permission);
	if (!validate) {
		const file = new URL(`../access/${permission.replace(/:/g, "-")}.json`, import.meta.url);
		const schema = JSON.parse(fs.readFileSync(file, { encoding: "utf8" }));
		validate = accessAjv.compile(createAccessSchema(permission, schema));
		accessValidators.set(permission, validate);
	}
	return validate;
};

export { compileAccess, compileBody, compileParams };
