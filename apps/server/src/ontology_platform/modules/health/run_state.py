"""检查记录与任务队列的统一运行状态。查询中 r 指检查运行，j 指关联的后台任务。"""

# 队列可能在写入检查结果之前终止。已有检查终态优先，不能把仅完成调度当成检查通过。
RUN_STATE = """
    CASE WHEN r.state IN ('complete','timeout','failed') THEN r.state
         WHEN j.state='running' THEN 'running'
         WHEN j.state IN ('manual','failed','cancelled','succeeded')
              THEN CASE WHEN j.error='TimeoutError' THEN 'timeout' ELSE 'failed' END
         ELSE r.state END
"""
