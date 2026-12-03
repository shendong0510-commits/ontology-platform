"""按登记顺序分配本次可读页数，返回当前借阅记录分到的页数。"""


def run(inputs):
    remaining = inputs["capacity"]
    for record in inputs["queue"]:
        allocated = min(remaining, record["properties"]["pagesRead"])
        if record["primaryKey"] == inputs["focus"]:
            return str(allocated)
        remaining -= allocated
    return "0"
