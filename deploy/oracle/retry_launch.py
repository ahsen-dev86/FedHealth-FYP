"""Try once to create the FedHealth server on Oracle's Always Free ARM capacity.

Run by .github/workflows/oracle-capacity-retry.yml every few minutes until it
succeeds. Uses the restricted "fedhealth-launcher" Oracle user (it can only
manage servers and use the network); credentials come from GitHub secrets:
OCI_USER, OCI_TENANCY, OCI_FINGERPRINT, OCI_KEY (private key PEM), OCI_REGION.

Stays inside Always Free: VM.Standard.A1.Flex at 4 OCPU / 24 GB (then 2 / 12 if
the full size has no capacity), 100 GB boot volume, Ubuntu 24.04. The network
must already exist (deploy/oracle/create-vm.sh made it). The logs of a public
repository are public, so no Oracle IDs are printed.

Writes to $GITHUB_OUTPUT: status=exists|created|no_capacity and ip=<public ip>.

  python retry_launch.py                 # one attempt round
  python retry_launch.py --loop 340      # keep trying every 5 minutes for 340 minutes
"""
import os
import sys
import time

import oci

NAME = "fedhealth-server"
SHAPES = [(4, 24), (2, 12)]
SSH_KEY = os.environ["SSH_PUBLIC_KEY"]


def output(**kv):
    with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a") as f:
        for k, v in kv.items():
            f.write(f"{k}={v}\n")


def public_ip(compute, network, tenancy, instance_id):
    for att in compute.list_vnic_attachments(tenancy, instance_id=instance_id).data:
        if att.lifecycle_state == "ATTACHED":
            return network.get_vnic(att.vnic_id).data.public_ip
    return ""


def main():
    key = os.environ["OCI_KEY"]
    config = {
        "user": os.environ["OCI_USER"], "tenancy": os.environ["OCI_TENANCY"],
        "fingerprint": os.environ["OCI_FINGERPRINT"], "region": os.environ.get("OCI_REGION", "ap-mumbai-1"),
        "key_content": key,
    }
    oci.config.validate_config(config)
    t = config["tenancy"]
    no_retry = oci.retry.NoneRetryStrategy()
    compute = oci.core.ComputeClient(config, retry_strategy=no_retry)
    network = oci.core.VirtualNetworkClient(config)
    identity = oci.identity.IdentityClient(config)

    live = [i for i in compute.list_instances(t, display_name=NAME).data
            if i.lifecycle_state not in ("TERMINATED", "TERMINATING")]
    if live:
        ip = public_ip(compute, network, t, live[0].id)
        print(f"server already exists ({live[0].lifecycle_state}), public IP {ip or 'pending'}")
        output(status="exists", ip=ip)
        return "exists"

    subnets = [s for s in network.list_subnets(t).data if s.display_name == "fedhealth-subnet"]
    if not subnets:
        sys.exit("fedhealth-subnet not found: run deploy/oracle/create-vm.sh in Cloud Shell once first")
    images = compute.list_images(t, operating_system="Canonical Ubuntu", operating_system_version="24.04",
                                 shape="VM.Standard.A1.Flex", sort_by="TIMECREATED", sort_order="DESC").data
    ads = [a.name for a in identity.list_availability_domains(t).data]

    for ocpus, mem in SHAPES:
        for ad in ads:
            details = oci.core.models.LaunchInstanceDetails(
                compartment_id=t, availability_domain=ad, display_name=NAME, shape="VM.Standard.A1.Flex",
                shape_config=oci.core.models.LaunchInstanceShapeConfigDetails(ocpus=ocpus, memory_in_gbs=mem),
                source_details=oci.core.models.InstanceSourceViaImageDetails(image_id=images[0].id,
                                                                            boot_volume_size_in_gbs=100),
                create_vnic_details=oci.core.models.CreateVnicDetails(subnet_id=subnets[0].id, assign_public_ip=True),
                metadata={"ssh_authorized_keys": SSH_KEY},
            )
            try:
                inst = compute.launch_instance(details).data
            except oci.exceptions.ServiceError as e:
                if "capacity" in (e.message or "").lower():
                    print(f"{ocpus} OCPU / {mem} GB: out of host capacity")
                    time.sleep(30)  # back-to-back launch calls are rate-limited (429)
                    continue
                if e.status == 429:
                    print("Oracle rate limit; trying again next run")
                    return "no_capacity"
                raise
            print(f"launched {ocpus} OCPU / {mem} GB; waiting for it to start")
            for _ in range(40):
                if compute.get_instance(inst.id).data.lifecycle_state == "RUNNING":
                    break
                time.sleep(10)
            ip = public_ip(compute, network, t, inst.id)
            print(f"RUNNING, public IP {ip}")
            output(status="created", ip=ip, size=f"{ocpus} OCPU / {mem} GB")
            return "created"
    return "no_capacity"


if __name__ == "__main__":
    minutes = int(sys.argv[sys.argv.index("--loop") + 1]) if "--loop" in sys.argv else 0
    deadline = time.time() + minutes * 60
    attempt = 0
    while True:
        attempt += 1
        print(time.strftime("%H:%M UTC", time.gmtime()), f"attempt {attempt}", flush=True)
        try:
            status = main()
        except oci.exceptions.ServiceError as e:
            if not minutes:
                raise
            print(f"Oracle error {e.status} {e.code}; trying again later")
            status = "no_capacity"
        if status != "no_capacity" or time.time() + 300 > deadline:
            break
        time.sleep(300)
    if status == "no_capacity":
        output(status="no_capacity")
