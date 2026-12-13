// Ed Callaghan
// Dump ots configuration payload into Offline-compatible text and json
// October 2026

#include "otsdaq-mu2e-tracker/TablePlugins/SubsystemTrackerParametersTable.h"

namespace ots{
  SubsystemTrackerParametersTable::SubsystemTrackerParametersTable(): TableBase("SubsystemTrackerParametersTable"){
      /**/
  }

  void SubsystemTrackerParametersTable::init(ConfigurationManager* configManager){
    // locally lock filesystem access
	  isFirstAppInContext_ = configManager->isOwnerFirstAppInContext();
    if (isFirstAppInContext_){
			this->buildPanelMap(configManager);

      std::string path = getenv("DBSERVICE_ONLINE_PATH");
      if (0 < path.size()){
        path = path + std::string("/");
        path = path + std::string("TrkStrawStatusShort.txt");
        std::ofstream out(path);
        // TODO should this be a hard throw? or just log and move on?
        if (!out){
          __SS__ << "Failed to open file: "
                 << path
                 << __E__;
          __SS_THROW__;
        }
        else{
          try{
            auto content = this->generateTrkStrawStatusShort(configManager);
            out << content;
            out.close();
						_table = content;
          }
          catch(const std::exception& e) {
            __SS__ << "Failed to write offline table "
                   << "TrkStrawStatusShort"
                   << " to file: "
                   << e.what()
                   << __E__;
            __SS_THROW__;
          }
        }
      }
    }
  }

  std::string SubsystemTrackerParametersTable::getStructureAsJSON(const ConfigurationManager* configManager){
		std::string name = "TrkStrawStatusShort";
		std::stringstream stream;
		stream
			<< "{"
				<< "\"DBServiceTables\": {"
					<< "\"" << name << "\": "
          << "\"" << StringMacros::escapeJSONStringEntities(_table) << "\""
				<< "}"
			<< "}";
		auto rv = stream.str();
		return rv;
  }

/*
  std::string SubsystemTrackerParametersTable::initPrereqsForARTDAQ(const ConfigurationManager* configManager){
    __SS__ << "TODO: implement initPrereqsForARTDAQ() for "
           << getTableName()
           << "'"
           << __E__;
    __SS_ONLY_THROW__;
  }

  std::string SubsystemTrackerParametersTable::getFclValueForARTDAQ(const ConfigurationManager* configManager, const std::string& field){
    __SS__ << "TODO: implement getFclValueForARTDAQ() for "
           << getTableName()
           << "'"
           << __E__;
    __SS_ONLY_THROW__;
  }
*/

  void SubsystemTrackerParametersTable::buildPanelMap(ConfigurationManager* configManager){
    ConfigurationTree tree = configManager->getNode("SubsystemTrackerPanelMapTable");
		for (const auto& node: tree.getChildren()){
			auto row = node.second;
			auto mnid = row.getNode("MNID").getValue<std::string>();
			auto plane = row.getNode("OfflinePlane").getValue<uint16_t>();
			auto panel = row.getNode("OfflinePanel").getValue<uint16_t>();
			// TODO: throw on overwrite?
			_panel_map[mnid] = std::make_pair(plane, panel);
		}
	}

  std::string SubsystemTrackerParametersTable::generateTrkStrawStatusShort(ConfigurationManager* configManager){
    std::stringstream stream;
    stream << "TABLE TrkStrawStatusShort" << std::endl;
    stream << std::endl;

    ConfigurationTree tree = configManager->getNode("SubsystemTrackerChannelsTable");
    NodeList nodes = tree.getChildren();
    for (const auto& node: nodes){
      auto config = node.second;

			// map mnid to offline coordinates
      auto mnid = config.getNode("GroupID").getValue<std::string>(); // MNID
			auto offline = _panel_map.at(mnid);

			// generate StrawId-TM using online channel supplement
			auto plane = offline.first;
			auto panel = offline.second;
			auto straw = config.getNode("Channel").getValue<uint16_t>();
      auto strawid = mu2e::StrawId(plane, panel, straw);

			// actual mask
      auto enabled = config.getNode("Enabled").getValue<bool>();

			// mark masked out channels
      if (!enabled){
        std::string id = std::to_string(strawid.plane())
                       + "_"
                       + std::to_string(strawid.panel())
                       + "_"
                       + std::to_string(strawid.straw());
        stream << id << "," << "Disabled" << std::endl;
      }
    }

    auto rv = stream.str();
    return rv;
  }
  DEFINE_OTS_TABLE(SubsystemTrackerParametersTable)
}
