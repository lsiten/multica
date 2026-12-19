const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withXcodeProject } = require("expo/config-plugins");

module.exports = (config) => withXcodeProject(config, (mod) => {
  const { platformProjectRoot, projectName } = mod.modRequest;
  const filename = "MulticaDesktopFrame.m";
  const filepath = path.join(projectName, filename);
  fs.copyFileSync(path.join(__dirname, filename), path.join(platformProjectRoot, filepath));
  if (!mod.modResults.hasFile(filepath)) {
    IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath, groupName: projectName, project: mod.modResults });
  }
  return mod;
});
