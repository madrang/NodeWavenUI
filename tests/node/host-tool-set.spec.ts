/**
 * Specs for the tool set of the MCP host: the host serves the page tools and the tasks tool, and
 * it leaves the command tools out, because the harness of the external agent carries its own.
 */

import { expect } from 'chai';
import { COMMAND_TOOL_DEFINITIONS, hostServesTool } from '../../dist/shared/command-tool.js';
import { TASK_TOOL_DEFINITIONS } from '../../dist/shared/task-tool.js';
import { WINDOW_TOOL_DEFINITIONS } from '../../dist/shared/window-tools.js';

describe('the tool set of the MCP host', () => {
  it('serves the page tools and the tasks tool, and leaves the command tools out', () => {
    expect(COMMAND_TOOL_DEFINITIONS.length).to.be.greaterThan(0);
    for (const definition of COMMAND_TOOL_DEFINITIONS) {
      expect(hostServesTool(definition.name), definition.name).to.equal(false);
    }
    for (const definition of [...WINDOW_TOOL_DEFINITIONS, ...TASK_TOOL_DEFINITIONS]) {
      expect(hostServesTool(definition.name), definition.name).to.equal(true);
    }
  });
});
