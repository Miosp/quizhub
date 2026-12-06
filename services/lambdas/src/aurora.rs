//! Custom resource for the Aurora cluster. The free account plan only creates clusters with express
//! configuration, and CloudFormation cannot place those in a VPC yet. Each call moves the cluster one
//! step towards the wanted settings, so the provider calls it again until it reports completion.

use std::str::FromStr;

use anyhow::Context;
use aws_sdk_rds::error::ProvideErrorMetadata;
use aws_sdk_rds::operation::create_db_instance::CreateDBInstanceError;
use aws_sdk_rds::operation::describe_db_clusters::DescribeDBClustersError;
use aws_sdk_rds::operation::modify_db_cluster::ModifyDBClusterError;
use aws_sdk_rds::types::{DbCluster, ServerlessV2ScalingConfiguration, Tag};
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};

const ENGINE: &str = "aurora-postgresql";
const READER_CLASS: &str = "db.serverless";
const READER_SUFFIX: &str = "-reader";
const AVAILABLE: &str = "available";
/// States that do not end by waiting.
const BROKEN_STATES: [&str; 6] = [
    "failed",
    "stopped",
    "incompatible-network",
    "incompatible-parameters",
    "inaccessible-encryption-credentials",
    "storage-full",
];

/// Request of the custom resource provider. CloudFormation passes every property as a string.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Request {
    pub request_type: RequestType,
    pub resource_properties: Settings,
    /// Only in updates.
    #[serde(default)]
    pub old_resource_properties: Option<Settings>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum RequestType {
    Create,
    Update,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Settings {
    pub cluster_identifier: String,
    pub subnet_group_name: String,
    pub security_group_id: String,
    /// Zones of the subnet group, in order of preference for the reader.
    #[serde(deserialize_with = "comma_separated")]
    pub zones: Vec<String>,
    #[serde(deserialize_with = "from_string")]
    pub min_capacity: f64,
    #[serde(deserialize_with = "from_string")]
    pub max_capacity: f64,
    #[serde(deserialize_with = "from_string")]
    pub seconds_until_auto_pause: i32,
    #[serde(deserialize_with = "from_string")]
    pub backup_retention_days: i32,
    #[serde(deserialize_with = "from_string")]
    pub reader_promotion_tier: i32,
    #[serde(default)]
    pub tags: Vec<ResourceTag>,
}

impl Settings {
    fn reader_identifier(&self) -> String {
        format!("{}{READER_SUFFIX}", self.cluster_identifier)
    }

    /// RDS only knows a pause delay while the cluster may pause.
    fn seconds_until_auto_pause(&self) -> Option<i32> {
        (self.min_capacity == 0.0).then_some(self.seconds_until_auto_pause)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ResourceTag {
    pub key: String,
    pub value: String,
}

fn from_string<'de, D: Deserializer<'de>, T: FromStr>(deserializer: D) -> Result<T, D::Error> {
    let text = String::deserialize(deserializer)?;
    text.parse().map_err(|_| D::Error::custom(format!("not a number: {text}")))
}

fn comma_separated<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    let text = String::deserialize(deserializer)?;
    Ok(text.split(',').map(str::trim).filter(|zone| !zone.is_empty()).map(String::from).collect())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct EventResponse {
    pub physical_resource_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct CompletionResponse {
    pub is_complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<ClusterOutputs>,
}

impl CompletionResponse {
    fn waiting() -> Self {
        Self { is_complete: false, data: None }
    }
}

/// Attributes of the custom resource.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "PascalCase")]
pub struct ClusterOutputs {
    pub endpoint: String,
    pub resource_id: String,
    pub arn: String,
}

/// What the account holds now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Observed {
    pub cluster: Option<ClusterState>,
    pub instances: Vec<InstanceState>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ClusterState {
    pub status: String,
    pub deletion_protection: bool,
    pub backup_retention_days: i32,
    pub min_capacity: f64,
    pub max_capacity: f64,
    pub seconds_until_auto_pause: Option<i32>,
    pub tags: Vec<ResourceTag>,
    pub outputs: Option<ClusterOutputs>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstanceState {
    pub identifier: String,
    pub status: String,
    pub zone: Option<String>,
    pub writer: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    CreateCluster,
    Wait(String),
    Broken(String),
    ApplySettings,
    AddTags(Vec<ResourceTag>),
    RemoveTags(Vec<String>),
    CreateReader { zone: Option<String> },
    Done(ClusterOutputs),
}

/// The next change towards `settings`. One change per call, because most of them make RDS busy.
pub fn next_step(settings: &Settings, observed: &Observed) -> Step {
    let Some(cluster) = &observed.cluster else {
        return Step::CreateCluster;
    };
    let states = std::iter::once(("cluster", cluster.status.as_str()))
        .chain(observed.instances.iter().map(|instance| (instance.identifier.as_str(), instance.status.as_str())));
    let busy: Vec<String> =
        states.filter(|(_, status)| *status != AVAILABLE).map(|(name, s)| format!("{name} is {s}")).collect();
    if let Some(broken) = busy.iter().find(|state| BROKEN_STATES.iter().any(|b| state.ends_with(&format!(" is {b}")))) {
        return Step::Broken(broken.clone());
    }
    if !busy.is_empty() {
        return Step::Wait(busy.join(", "));
    }
    let settings_differ = !cluster.deletion_protection
        || cluster.backup_retention_days != settings.backup_retention_days
        || cluster.min_capacity != settings.min_capacity
        || cluster.max_capacity != settings.max_capacity
        || cluster.seconds_until_auto_pause != settings.seconds_until_auto_pause();
    if settings_differ {
        return Step::ApplySettings;
    }
    let missing: Vec<ResourceTag> = settings.tags.iter().filter(|tag| !cluster.tags.contains(tag)).cloned().collect();
    if !missing.is_empty() {
        return Step::AddTags(missing);
    }
    let reader = settings.reader_identifier();
    if !observed.instances.iter().any(|instance| instance.identifier == reader) {
        let writer_zone = observed.instances.iter().find(|instance| instance.writer).and_then(|i| i.zone.as_deref());
        let zone = settings.zones.iter().find(|zone| Some(zone.as_str()) != writer_zone).cloned();
        return Step::CreateReader { zone };
    }
    match &cluster.outputs {
        Some(outputs) => Step::Done(outputs.clone()),
        None => Step::Wait("the cluster has no endpoint yet".into()),
    }
}

/// Like `next_step`, but once the cluster is ready, tags that an update dropped from the settings are removed
/// too. Tags that never were in the settings stay, because RDS and other tools add their own.
pub fn next_step_of(request: &Request, observed: &Observed) -> Step {
    let settings = &request.resource_properties;
    let step = next_step(settings, observed);
    let (Step::Done(_), Some(old), Some(cluster)) = (&step, &request.old_resource_properties, &observed.cluster) else {
        return step;
    };
    let kept = |key: &str| settings.tags.iter().any(|tag| tag.key == key);
    let present = |key: &str| cluster.tags.iter().any(|tag| tag.key == key);
    let dropped: Vec<String> =
        old.tags.iter().map(|tag| tag.key.clone()).filter(|key| !kept(key) && present(key)).collect();
    if dropped.is_empty() { step } else { Step::RemoveTags(dropped) }
}

/// `onEvent`: the cluster keeps its identifier, and deleting the resource keeps the cluster. Settings that
/// would need a new cluster are refused, because the free plan has no room for a second one.
pub fn on_event(request: &Request) -> anyhow::Result<EventResponse> {
    let new = &request.resource_properties;
    if let (RequestType::Update, Some(old)) = (request.request_type, &request.old_resource_properties) {
        let fixed = [
            ("ClusterIdentifier", &old.cluster_identifier, &new.cluster_identifier),
            ("SubnetGroupName", &old.subnet_group_name, &new.subnet_group_name),
            ("SecurityGroupId", &old.security_group_id, &new.security_group_id),
        ];
        if let Some((name, _, _)) = fixed.iter().find(|(_, old, new)| old != new) {
            anyhow::bail!("{name} of an existing cluster cannot change");
        }
    }
    Ok(EventResponse { physical_resource_id: new.cluster_identifier.clone() })
}

/// `isComplete`: takes the next step and reports whether the cluster is ready.
pub async fn is_complete(client: &aws_sdk_rds::Client, request: Request) -> anyhow::Result<CompletionResponse> {
    if request.request_type == RequestType::Delete {
        return Ok(CompletionResponse { is_complete: true, data: None });
    }
    let settings = &request.resource_properties;
    let step = next_step_of(&request, &observe(client, &settings.cluster_identifier).await?);
    tracing::info!(cluster = settings.cluster_identifier, ?step, "next step");
    match step {
        Step::Done(outputs) => return Ok(CompletionResponse { is_complete: true, data: Some(outputs) }),
        Step::Broken(state) => anyhow::bail!("the cluster cannot become ready: {state}"),
        Step::Wait(_) => {}
        Step::CreateCluster => create_cluster(client, settings).await?,
        Step::ApplySettings => apply_settings(client, settings).await?,
        Step::AddTags(tags) => add_tags(client, settings, tags).await?,
        Step::RemoveTags(keys) => remove_tags(client, settings, keys).await?,
        Step::CreateReader { zone } => create_reader(client, settings, zone).await?,
    }
    Ok(CompletionResponse::waiting())
}

async fn observe(client: &aws_sdk_rds::Client, identifier: &str) -> anyhow::Result<Observed> {
    let clusters = match client.describe_db_clusters().db_cluster_identifier(identifier).send().await {
        Ok(output) => output,
        Err(error) if matches!(error.as_service_error(), Some(DescribeDBClustersError::DbClusterNotFoundFault(_))) => {
            return Ok(Observed::default());
        }
        Err(error) => return Err(error).context("describing the cluster"),
    };
    let Some(cluster) = clusters.db_clusters().first() else {
        return Ok(Observed::default());
    };
    let instances = client
        .describe_db_instances()
        .filters(aws_sdk_rds::types::Filter::builder().name("db-cluster-id").values(identifier).build())
        .send()
        .await
        .context("describing the instances")?;
    let writers: Vec<&str> = cluster
        .db_cluster_members()
        .iter()
        .filter(|member| member.is_cluster_writer() == Some(true))
        .filter_map(|member| member.db_instance_identifier())
        .collect();
    let instances = instances
        .db_instances()
        .iter()
        .map(|instance| {
            let identifier = instance.db_instance_identifier().unwrap_or_default().to_owned();
            InstanceState {
                writer: writers.contains(&identifier.as_str()),
                status: instance.db_instance_status().unwrap_or_default().to_owned(),
                zone: instance.availability_zone().map(String::from),
                identifier,
            }
        })
        .collect();
    Ok(Observed { cluster: Some(cluster_state(cluster)), instances })
}

fn cluster_state(cluster: &DbCluster) -> ClusterState {
    let scaling = cluster.serverless_v2_scaling_configuration();
    let outputs = match (cluster.endpoint(), cluster.db_cluster_resource_id(), cluster.db_cluster_arn()) {
        (Some(endpoint), Some(resource_id), Some(arn)) => {
            Some(ClusterOutputs { endpoint: endpoint.into(), resource_id: resource_id.into(), arn: arn.into() })
        }
        _ => None,
    };
    ClusterState {
        status: cluster.status().unwrap_or_default().to_owned(),
        deletion_protection: cluster.deletion_protection().unwrap_or(false),
        backup_retention_days: cluster.backup_retention_period().unwrap_or_default(),
        min_capacity: scaling.and_then(|scaling| scaling.min_capacity()).unwrap_or_default(),
        max_capacity: scaling.and_then(|scaling| scaling.max_capacity()).unwrap_or_default(),
        seconds_until_auto_pause: scaling.and_then(|scaling| scaling.seconds_until_auto_pause()),
        tags: cluster
            .tag_list()
            .iter()
            .filter_map(|tag| Some(ResourceTag { key: tag.key()?.into(), value: tag.value()?.into() }))
            .collect(),
        outputs,
    }
}

async fn create_cluster(client: &aws_sdk_rds::Client, settings: &Settings) -> anyhow::Result<()> {
    client
        .create_db_cluster()
        .db_cluster_identifier(&settings.cluster_identifier)
        .engine(ENGINE)
        .with_express_configuration(true)
        .enable_vpc_networking(true)
        .enable_internet_access_gateway(false)
        .db_subnet_group_name(&settings.subnet_group_name)
        .vpc_security_group_ids(&settings.security_group_id)
        .send()
        .await
        .context("creating the cluster")?;
    Ok(())
}

async fn apply_settings(client: &aws_sdk_rds::Client, settings: &Settings) -> anyhow::Result<()> {
    let scaling = ServerlessV2ScalingConfiguration::builder()
        .min_capacity(settings.min_capacity)
        .max_capacity(settings.max_capacity)
        .set_seconds_until_auto_pause(settings.seconds_until_auto_pause())
        .build();
    let result = client
        .modify_db_cluster()
        .db_cluster_identifier(&settings.cluster_identifier)
        .apply_immediately(true)
        .deletion_protection(true)
        .backup_retention_period(settings.backup_retention_days)
        .serverless_v2_scaling_configuration(scaling)
        .send()
        .await;
    match result {
        Ok(_) => Ok(()),
        // RDS became busy after it was observed; the next call tries again.
        Err(error) if matches!(error.as_service_error(), Some(ModifyDBClusterError::InvalidDbClusterStateFault(_))) => {
            tracing::info!(message = error.message(), "settings not applied yet");
            Ok(())
        }
        Err(error) => Err(error).context("changing the cluster settings"),
    }
}

async fn cluster_arn(client: &aws_sdk_rds::Client, settings: &Settings) -> anyhow::Result<String> {
    client
        .describe_db_clusters()
        .db_cluster_identifier(&settings.cluster_identifier)
        .send()
        .await?
        .db_clusters()
        .first()
        .and_then(|cluster| cluster.db_cluster_arn().map(String::from))
        .context("the cluster has no ARN")
}

async fn add_tags(client: &aws_sdk_rds::Client, settings: &Settings, tags: Vec<ResourceTag>) -> anyhow::Result<()> {
    let arn = cluster_arn(client, settings).await?;
    let tags = tags.into_iter().map(|tag| Tag::builder().key(tag.key).value(tag.value).build());
    client.add_tags_to_resource().resource_name(arn).set_tags(Some(tags.collect())).send().await?;
    Ok(())
}

async fn remove_tags(client: &aws_sdk_rds::Client, settings: &Settings, keys: Vec<String>) -> anyhow::Result<()> {
    let arn = cluster_arn(client, settings).await?;
    client.remove_tags_from_resource().resource_name(arn).set_tag_keys(Some(keys)).send().await?;
    Ok(())
}

async fn create_reader(client: &aws_sdk_rds::Client, settings: &Settings, zone: Option<String>) -> anyhow::Result<()> {
    let result = client
        .create_db_instance()
        .db_instance_identifier(settings.reader_identifier())
        .db_cluster_identifier(&settings.cluster_identifier)
        .engine(ENGINE)
        .db_instance_class(READER_CLASS)
        .promotion_tier(settings.reader_promotion_tier)
        .set_availability_zone(zone)
        .send()
        .await;
    match result {
        Ok(_) => Ok(()),
        Err(error)
            if matches!(
                error.as_service_error(),
                Some(
                    CreateDBInstanceError::InvalidDbClusterStateFault(_)
                        | CreateDBInstanceError::DbInstanceAlreadyExistsFault(_)
                )
            ) =>
        {
            tracing::info!(code = error.code(), "reader not created yet");
            Ok(())
        }
        Err(error) => Err(error).context("creating the reader"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Settings {
        Settings {
            cluster_identifier: "quizhub".into(),
            subnet_group_name: "data".into(),
            security_group_id: "sg-1".into(),
            zones: vec!["eu-central-1a".into(), "eu-central-1b".into()],
            min_capacity: 0.0,
            max_capacity: 4.0,
            seconds_until_auto_pause: 300,
            backup_retention_days: 1,
            reader_promotion_tier: 0,
            tags: vec![ResourceTag { key: "backup".into(), value: "daily".into() }],
        }
    }

    fn outputs() -> ClusterOutputs {
        ClusterOutputs { endpoint: "quizhub.cluster".into(), resource_id: "cluster-ABC".into(), arn: "arn:c".into() }
    }

    fn instance(identifier: &str, writer: bool, zone: &str) -> InstanceState {
        InstanceState { identifier: identifier.into(), status: AVAILABLE.into(), zone: Some(zone.into()), writer }
    }

    /// A cluster that matches `settings()`, with a writer and a reader.
    fn ready() -> Observed {
        Observed {
            cluster: Some(ClusterState {
                status: AVAILABLE.into(),
                deletion_protection: true,
                backup_retention_days: 1,
                min_capacity: 0.0,
                max_capacity: 4.0,
                seconds_until_auto_pause: Some(300),
                tags: settings().tags,
                outputs: Some(outputs()),
            }),
            instances: vec![
                instance("quizhub-instance-1", true, "eu-central-1a"),
                instance("quizhub-reader", false, "eu-central-1b"),
            ],
        }
    }

    fn with_cluster(change: impl FnOnce(&mut ClusterState)) -> Observed {
        let mut observed = ready();
        change(observed.cluster.as_mut().unwrap());
        observed
    }

    #[test]
    fn a_missing_cluster_is_created() {
        assert_eq!(next_step(&settings(), &Observed::default()), Step::CreateCluster);
    }

    #[test]
    fn nothing_changes_while_the_cluster_or_an_instance_is_busy() {
        let creating = with_cluster(|cluster| cluster.status = "creating".into());
        assert_eq!(next_step(&settings(), &creating), Step::Wait("cluster is creating".into()));

        let mut instance_busy = ready();
        instance_busy.instances[1].status = "creating".into();
        assert_eq!(next_step(&settings(), &instance_busy), Step::Wait("quizhub-reader is creating".into()));
    }

    #[test]
    fn a_broken_cluster_or_instance_fails_instead_of_waiting() {
        let stopped = with_cluster(|cluster| cluster.status = "stopped".into());
        assert_eq!(next_step(&settings(), &stopped), Step::Broken("cluster is stopped".into()));

        let mut failed = ready();
        failed.instances[0].status = "incompatible-network".into();
        let step = next_step(&settings(), &failed);
        assert_eq!(step, Step::Broken("quizhub-instance-1 is incompatible-network".into()));
    }

    #[test]
    fn the_pause_delay_only_matters_while_the_cluster_may_pause() {
        let mut always_on = settings();
        always_on.min_capacity = 0.5;
        let observed = with_cluster(|cluster| {
            cluster.min_capacity = 0.5;
            cluster.seconds_until_auto_pause = None;
        });
        assert_eq!(next_step(&always_on, &observed), Step::Done(outputs()));
    }

    #[test]
    fn every_differing_setting_is_applied() {
        let changes: [fn(&mut ClusterState); 5] = [
            |cluster| cluster.deletion_protection = false,
            |cluster| cluster.backup_retention_days = 7,
            |cluster| cluster.min_capacity = 0.5,
            |cluster| cluster.max_capacity = 2.0,
            |cluster| cluster.seconds_until_auto_pause = None,
        ];
        for change in changes {
            assert_eq!(next_step(&settings(), &with_cluster(change)), Step::ApplySettings);
        }
    }

    #[test]
    fn only_missing_tags_are_added() {
        let mut wanted = settings();
        wanted.tags.push(ResourceTag { key: "backup-continuous".into(), value: "enabled".into() });
        let step = next_step(&wanted, &ready());
        assert_eq!(step, Step::AddTags(vec![ResourceTag { key: "backup-continuous".into(), value: "enabled".into() }]));
    }

    #[test]
    fn tags_that_an_update_dropped_are_removed_once_the_cluster_is_ready() {
        let continuous = ResourceTag { key: "backup-continuous".into(), value: "enabled".into() };
        let mut old = settings();
        old.tags.push(continuous.clone());
        let update = Request {
            request_type: RequestType::Update,
            resource_properties: settings(),
            old_resource_properties: Some(old),
        };
        let tagged = with_cluster(|cluster| cluster.tags.push(continuous.clone()));
        assert_eq!(next_step_of(&update, &tagged), Step::RemoveTags(vec!["backup-continuous".into()]));
        assert_eq!(next_step_of(&update, &ready()), Step::Done(outputs()));

        let busy = with_cluster(|cluster| {
            cluster.tags.push(continuous.clone());
            cluster.status = "modifying".into();
        });
        assert_eq!(next_step_of(&update, &busy), Step::Wait("cluster is modifying".into()));
    }

    #[test]
    fn tags_the_settings_never_had_stay() {
        let create = Request {
            request_type: RequestType::Create,
            resource_properties: settings(),
            old_resource_properties: None,
        };
        let foreign =
            with_cluster(|cluster| cluster.tags.push(ResourceTag { key: "owner".into(), value: "rds".into() }));
        assert_eq!(next_step_of(&create, &foreign), Step::Done(outputs()));
    }

    #[test]
    fn a_reader_that_became_the_writer_is_not_created_again() {
        let mut observed = ready();
        observed.instances = vec![instance("quizhub-reader", true, "eu-central-1b")];
        assert_eq!(next_step(&settings(), &observed), Step::Done(outputs()));
    }

    #[test]
    fn settings_that_need_a_new_cluster_are_refused() {
        let update = |change: fn(&mut Settings)| {
            let mut new = settings();
            change(&mut new);
            Request {
                request_type: RequestType::Update,
                resource_properties: new,
                old_resource_properties: Some(settings()),
            }
        };
        assert!(on_event(&update(|s| s.security_group_id = "sg-2".into())).is_err());
        assert!(on_event(&update(|s| s.subnet_group_name = "other".into())).is_err());
        assert!(on_event(&update(|s| s.cluster_identifier = "other".into())).is_err());
        assert_eq!(on_event(&update(|s| s.max_capacity = 2.0)).unwrap().physical_resource_id, "quizhub");
    }

    #[test]
    fn the_reader_goes_to_another_zone_than_the_writer() {
        let mut observed = ready();
        observed.instances.truncate(1);
        observed.instances[0].zone = Some("eu-central-1a".into());
        assert_eq!(next_step(&settings(), &observed), Step::CreateReader { zone: Some("eu-central-1b".into()) });

        observed.instances[0].zone = Some("eu-central-1b".into());
        assert_eq!(next_step(&settings(), &observed), Step::CreateReader { zone: Some("eu-central-1a".into()) });
    }

    #[test]
    fn a_ready_cluster_reports_its_outputs() {
        assert_eq!(next_step(&settings(), &ready()), Step::Done(outputs()));
    }

    #[test]
    fn properties_arrive_as_strings() {
        let request: Request = serde_json::from_value(serde_json::json!({
            "RequestType": "Create",
            "ResourceProperties": {
                "ServiceToken": "arn:aws:lambda:x",
                "ClusterIdentifier": "quizhub",
                "SubnetGroupName": "data",
                "SecurityGroupId": "sg-1",
                "Zones": "eu-central-1a,eu-central-1b",
                "MinCapacity": "0",
                "MaxCapacity": "4",
                "SecondsUntilAutoPause": "300",
                "BackupRetentionDays": "1",
                "ReaderPromotionTier": "0",
                "Tags": [{ "Key": "backup", "Value": "daily" }]
            }
        }))
        .unwrap();
        assert_eq!(request.resource_properties, settings());
        assert_eq!(on_event(&request).unwrap().physical_resource_id, "quizhub");
    }

    #[tokio::test]
    async fn deleting_the_resource_keeps_the_cluster() {
        let client = aws_sdk_rds::Client::from_conf(
            aws_sdk_rds::Config::builder().behavior_version(aws_sdk_rds::config::BehaviorVersion::latest()).build(),
        );
        let request = Request {
            request_type: RequestType::Delete,
            resource_properties: settings(),
            old_resource_properties: None,
        };
        // No call reaches RDS: the client has no region or credentials and would fail.
        let response = is_complete(&client, request).await.unwrap();
        assert_eq!(response, CompletionResponse { is_complete: true, data: None });
    }
}
